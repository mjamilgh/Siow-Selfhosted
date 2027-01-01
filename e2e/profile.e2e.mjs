#!/usr/bin/env node
// Focused Profile & Personalization browser E2E:
//   - real built frontend (dist/) + real headless Rust server + Chromium
//   - API contract: auth boundaries, validation, self-only edits, malicious/animated/
//     corrupt/oversized image rejection, member privilege escalation denial
//   - profile editor: live preview, validation, unsaved-changes guard, text/status/bio/
//     accent/presence edits, avatar & banner upload with crop zoom/pan, replace/reset/
//     remove/undo, client-side invalid/oversized rejection
//   - profile cards from member list, messages (author/avatar), mention chips, voice room,
//     voice panel, sidebar voice participants, user dock; "Message" + "Go to voice" actions
//   - privacy toggles (bio/status/activity/voice), invisible presence, realtime refresh
//   - custom badges admin UI (owner + administrator restrictions), role changes, realtime
//   - English LTR and Persian RTL; persistence across reload and server restart
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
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

const ART = path.join(ROOT, "e2e", "artifacts", "profile");
const REPORT = path.join(ART, "profile-e2e-report.json");
const CONSOLE_LOG = path.join(ART, "profile-e2e-console.log");
fs.mkdirSync(ART, { recursive: true });

const PORT = 39420 + Math.floor(Math.random() * 160);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_NAME = "Siow Profile E2E";
const OWNER = { username: "owner", password: "OwnerPass!123", display: "Server Owner" };
const ALICE = { username: "alice", display: "Alice", password: "AlicePass!123" };
const BOB = { username: "bob", display: "Bob", password: "BobPass!123" };
const CAROL = { username: "carol", display: "Carol", password: "CarolPass!123" };
const DAVE = { username: "dave", display: "Dave", password: "DavePass!123" };

const logs = [];
const results = [];
let browser = null;
let server = null;
let web = null;
let dataDir = null;
let fixturesDir = null;
let shotNo = 0;
let restartedBase = null;
let restartedServer = null;

const pages = {};
const ids = {};
const tokens = {};
let fixtures = {};

// ----------------------------------------------------------------- helpers

async function shot(page, name) {
  shotNo += 1;
  const file = path.join(ART, `profile-${String(shotNo).padStart(2, "0")}-${name}.png`);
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
    for (const [label, p] of Object.entries(pages)) {
      if (p && !p.isClosed()) {
        try {
          await p.screenshot({ path: path.join(ART, `profile-FAIL-${label}.png`) });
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
    restartedBase,
    finishedAt: new Date().toISOString(),
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
    logs,
  };
  fs.writeFileSync(REPORT, JSON.stringify(final, null, 2));
  fs.writeFileSync(CONSOLE_LOG, logs.join("\n"));
}

function escapeRe(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function assertPrivacy(actual, expected, message) {
  assert(actual && typeof actual === "object", `${message}: privacy object missing`);
  assertEqual(Object.keys(actual).sort().join(","), "activity,bio,status,voice", `${message}: privacy keys`);
  for (const key of ["bio", "status", "activity", "voice"]) {
    assertEqual(actual[key], expected[key], `${message}: privacy.${key}`);
  }
}

function assertNoRawKeys(text, where) {
  const m = /(?:^|[^A-Za-z0-9_])((?:profile|presence|badges|admin|common|settings|role)\.[A-Za-z][A-Za-z0-9_.]*)/.exec(text);
  assert(!m, `${where} contains raw i18n key: ${m ? m[1] : ""}`);
}

async function register(inviteCode, user) {
  const r = await apiJson(BASE, "/api/auth/register", {
    method: "POST",
    body: { invite_code: inviteCode, username: user.username, display_name: user.display, password: user.password },
  });
  assertEqual(r.status, 200, `register ${user.username}: ${r.text}`);
  return r.json;
}

async function patchProfileAs(token, body) {
  return apiJson(BASE, "/api/profile", { method: "PATCH", token, body });
}

async function apiUpload(pathname, token, { name, mime, buffer }) {
  const fd = new FormData();
  fd.append("file", new Blob([buffer], { type: mime }), name);
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const res = await fetch(BASE + pathname, { method: "POST", headers, body: fd });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  return { status: res.status, json, text };
}

async function apiRaw(urlPath, token, base = BASE) {
  const res = await fetch(base + urlPath, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  const buffer = Buffer.from(await res.arrayBuffer());
  return { status: res.status, contentType: res.headers.get("content-type") ?? "", buffer };
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/** Real 4x4 RGBA PNG with semi-transparent pixels (alpha preserved as PNG). */
function transparentPng() {
  const w = 4;
  const h = 4;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const o = row + 1 + x * 4;
      raw[o] = 40 + x * 40;
      raw[o + 1] = 120 + y * 30;
      raw[o + 2] = 220;
      raw[o + 3] = (x + y) % 2 === 0 ? 160 : 60;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function animatedPngStub() {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(8, 0);
  return Buffer.concat([png, len, Buffer.from("acTL"), Buffer.alloc(8), Buffer.alloc(4), Buffer.alloc(12)]);
}

function animatedWebpStub() {
  const head = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x24, 0, 0, 0]), Buffer.from("WEBP"), Buffer.from("VP8X")]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(10, 0);
  const flags = Buffer.alloc(10);
  flags[0] = 0x02;
  return Buffer.concat([head, size, flags]);
}

// ----------------------------------------------------------------- browser helpers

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
      localStorage.setItem("siow.internal.endpoint.v1", seedData.base);
    },
    { settings, base: BASE }
  );
  const page = await newLoggedPage(ctx, label, logs);
  await page.goto(web.url, { waitUntil: "domcontentloaded" });
  await waitAppReady(page);
  return page;
}

async function waitAppReady(page) {
  await page.locator(".app-shell").waitFor({ timeout: 25000 });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 15000 });
  await page.locator("textarea.composer-input").waitFor({ timeout: 15000 });
}

async function selectTextChannel(page, name, lang = "en") {
  const composer = page.locator("textarea.composer-input");
  if (await composer.count()) await composer.fill("");
  if (lang === "en") {
    await page.locator(`.sidebar .channel:has(.channel-name:text-is("${name}"))`).click();
  } else {
    const idx = name === "general" ? 0 : name === "media" ? 1 : 2;
    await page.locator(".sidebar nav.channels > section.sidebar-section").first().locator(".channel").nth(idx).click();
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

async function openSettings(page) {
  await page.locator(".user-dock-actions button:has(svg.lucide-settings)").click();
  await page.locator(".modal").waitFor({ timeout: 8000 });
}

async function closeSettings(page) {
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached", timeout: 8000 });
}

async function waitCard(page, expectedUsername) {
  const host = page.locator(".profile-card-host");
  await host.waitFor({ state: "visible", timeout: 8000 });
  await host.locator('[data-testid="mention-user-card"]').waitFor({ timeout: 8000 });
  await host.locator('[data-testid="profile-card-joined"]').waitFor({ timeout: 8000 });
  if (expectedUsername) {
    await waitFor(
      async () => (await host.locator(".profile-card-username").innerText()).trim() === `@${expectedUsername}`,
      `profile card shows @${expectedUsername}`,
      8000,
      60
    );
  }
  return host;
}

async function openCard(page, trigger, expectedUsername) {
  await trigger.click();
  return waitCard(page, expectedUsername);
}

async function closeCardIfOpen(page) {
  if (await page.locator(".profile-card-host").count()) {
    await page.keyboard.press("Escape");
    await page.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });
  }
}

async function openEditorFromDock(page) {
  await page.locator(".user-dock-avatar-btn").click();
  const host = await waitCard(page);
  await host.locator(".profile-card-actions button.btn-primary").click();
  await page.locator('[data-testid="profile-editor"]').waitFor({ timeout: 8000 });
  await page.locator("#profile-display-name").waitFor({ timeout: 8000 });
}

async function saveEditor(page, timeout = 25000) {
  await page.locator('[data-testid="profile-save"]').click();
  await page.locator('[data-testid="profile-editor"]').waitFor({ state: "detached", timeout });
}

async function closeEditorClean(page) {
  await page.locator('[data-testid="profile-cancel"]').click();
  if (await page.locator('[data-testid="profile-discard-bar"]').count()) {
    await page.locator('[data-testid="profile-discard"]').click();
  }
  await page.locator('[data-testid="profile-editor"]').waitFor({ state: "detached", timeout: 8000 });
}

function memberRow(page, userId) {
  return page.locator(`.member-row[data-user-id="${userId}"]`);
}

async function cardText(host) {
  return host.locator('[data-testid="mention-user-card"]').innerText();
}

function badgeRow(page, name) {
  return page
    .locator('[data-testid="badges-admin"] [data-badge-row]')
    .filter({ has: page.locator(".badge-row-title strong", { hasText: new RegExp(`^${escapeRe(name)}$`) }) });
}

async function makeImage(page, { width, height, type, quality = 0.92, name, variant }) {
  const dataUrl = await page.evaluate(
    ({ width, height, type, quality, variant }) => {
      const c = document.createElement("canvas");
      c.width = width;
      c.height = height;
      const g = c.getContext("2d");
      const grad = g.createLinearGradient(0, 0, width, height);
      if (variant === "banner") {
        grad.addColorStop(0, "#2b1055");
        grad.addColorStop(0.45, "#7597de");
        grad.addColorStop(1, "#ff8a00");
      } else {
        grad.addColorStop(0, "#0f766e");
        grad.addColorStop(0.5, "#22c55e");
        grad.addColorStop(1, "#facc15");
      }
      g.fillStyle = grad;
      g.fillRect(0, 0, width, height);
      for (let i = 0; i < 12; i++) {
        g.fillStyle = i % 2 ? "rgba(255,255,255,0.22)" : "rgba(0,0,0,0.25)";
        const r = Math.min(width, height) * (0.06 + i * 0.018);
        g.beginPath();
        g.arc((width * (i + 1)) / 13, height * (i % 2 ? 0.3 : 0.7), r, 0, Math.PI * 2);
        g.fill();
      }
      g.strokeStyle = "rgba(255,255,255,0.85)";
      g.lineWidth = Math.max(3, width / 150);
      g.strokeRect(g.lineWidth, g.lineWidth, width - g.lineWidth * 2, height - g.lineWidth * 2);
      g.fillStyle = "#ffffff";
      g.font = `bold ${Math.round(height * 0.18)}px sans-serif`;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(variant === "banner" ? "BANNER" : "AVATAR", width / 2, height / 2);
      return c.toDataURL(type, quality);
    },
    { width, height, type, quality, variant }
  );
  const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  if (!m) throw new Error("canvas toDataURL failed for " + type);
  const buffer = Buffer.from(m[2], "base64");
  const p = path.join(fixturesDir, name);
  fs.writeFileSync(p, buffer);
  return { path: p, buffer, mime: m[1] };
}

async function dragBy(page, locator, dx, dy) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  assert(box && box.width > 10 && box.height > 10, "crop stage has a bounding box");
  const sx = box.x + box.width / 2;
  const sy = box.y + box.height / 2;
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + dx, sy + dy, { steps: 8 });
  await page.mouse.up();
}

async function setRangeTo(page, slider, target) {
  await slider.scrollIntoViewIfNeeded();
  await slider.focus();
  await page.keyboard.press("Home");
  const steps = Math.round((target - 1) * 100);
  for (let i = 0; i < steps; i++) await page.keyboard.press("ArrowRight");
}

async function imageLoaded(page, url) {
  return page.evaluate(
    (src) =>
      new Promise((resolve) => {
        const img = new Image();
        img.onload = () => resolve({ ok: true, w: img.naturalWidth, h: img.naturalHeight });
        img.onerror = () => resolve({ ok: false, w: 0, h: 0 });
        img.src = src;
      }),
    url
  );
}

// ----------------------------------------------------------------- main

async function main() {
  dataDir = makeTempDir("siow-profile-e2e-");
  fixturesDir = makeTempDir("siow-profile-fixtures-");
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
  const bobLogin = await register((await apiCreateInvite(BASE, ownerLogin.token)).code, BOB);
  tokens.bob = bobLogin.token;
  ids.bob = bobLogin.user.id;
  const carolLogin = await register((await apiCreateInvite(BASE, ownerLogin.token)).code, CAROL);
  tokens.carol = carolLogin.token;
  ids.carol = carolLogin.user.id;
  const daveLogin = await register((await apiCreateInvite(BASE, ownerLogin.token)).code, DAVE);
  tokens.dave = daveLogin.token;
  ids.dave = daveLogin.user.id;
  // Dave is promoted to the built-in Administrator role (rank 80, has manage_roles).
  const promote = await apiJson(BASE, `/api/users/${ids.dave}/role`, {
    method: "PATCH",
    token: ownerLogin.token,
    body: { role_id: "administrator" },
  });
  assertEqual(promote.status, 200, `promote Dave: ${promote.text}`);
  assertEqual(promote.json.role_name, "Administrator", "Dave is Administrator");

  // =========================================================== 1. API contract
  await step("API contract: auth boundaries, validation, self-only edits, privilege escalation and image rejection", async () => {
    // Unauthenticated requests are rejected.
    assertEqual((await apiJson(BASE, "/api/profile")).status, 401, "GET /api/profile requires auth");
    assertEqual((await patchProfileAs(undefined, { bio: "x" })).status, 401, "PATCH /api/profile requires auth");
    assertEqual((await apiJson(BASE, `/api/users/${ids.alice}/profile`)).status, 401, "public profile requires auth");
    assertEqual((await apiJson(BASE, `/api/profile-images/${ids.alice}/avatar`)).status, 401, "profile image download requires auth");
    assertEqual(
      (await apiUpload("/api/profile/avatar", undefined, { name: "a.png", mime: "image/png", buffer: Buffer.from([1, 2, 3]) })).status,
      401,
      "avatar upload requires auth"
    );
    assertEqual((await apiJson(BASE, "/api/profile/avatar", { method: "DELETE" })).status, 401, "avatar delete requires auth");

    // Defaults and limits.
    const own = await apiJson(BASE, "/api/profile", { token: tokens.alice });
    assertEqual(own.status, 200, `own profile: ${own.text}`);
    const p = own.json.profile;
    assertEqual(p.id, ids.alice, "own profile belongs to the caller");
    assertEqual(p.presence, "online", "default presence is online");
    assertEqual(p.accent_color, p.avatar_color, "default accent falls back to generated avatar color");
    assertEqual(p.bio, "", "default bio is empty");
    assertEqual(p.custom_status, "", "default status is empty");
    assertPrivacy(p.privacy, { bio: true, status: true, activity: true, voice: true }, "privacy defaults");
    assertEqual(p.avatar_url ?? null, null, "no default avatar image");
    assertEqual(p.banner_url ?? null, null, "no default banner image");
    assertEqual(own.json.limits.bio_max, 190, "bio limit");
    assertEqual(own.json.limits.status_max, 80, "status limit");
    assertEqual(own.json.limits.display_name_max, 32, "display name limit");
    assertEqual(own.json.limits.avatar_max_bytes, 4 * 1024 * 1024, "avatar byte limit");
    assertEqual(own.json.limits.banner_max_bytes, 8 * 1024 * 1024, "banner byte limit");
    assertEqual(own.json.limits.avatar_size, 512, "avatar output size");
    assertEqual(own.json.limits.banner_width, 1200, "banner output width");
    assertEqual(own.json.limits.banner_height, 400, "banner output height");
    assertEqual(JSON.stringify(own.json.limits.allowed_types), JSON.stringify(["image/png", "image/jpeg", "image/webp"]), "allowed image types");

    // Body `user_id` can never retarget an edit; nothing leaks on the owner.
    const ownerBefore = (await apiJson(BASE, "/api/profile", { token: tokens.owner })).json.profile;
    const retarget = await patchProfileAs(tokens.alice, { user_id: ids.owner, accent_color: "#123456" });
    assertEqual(retarget.status, 200, `retarget attempt: ${retarget.text}`);
    assertEqual(retarget.json.profile.id, ids.alice, "user_id in body ignored");
    assertEqual(retarget.json.profile.accent_color, "#123456", "caller's accent updated");
    const ownerAfter = (await apiJson(BASE, "/api/profile", { token: tokens.owner })).json.profile;
    assertEqual(ownerAfter.accent_color, ownerBefore.accent_color, "owner profile untouched by body user_id");
    assertEqual(ownerAfter.display_name, ownerBefore.display_name, "owner display name untouched");
    // Explicit null resets accent back to the generated avatar color.
    const resetAccent = await patchProfileAs(tokens.alice, { accent_color: null });
    assertEqual(resetAccent.status, 200, "accent reset");
    assertEqual(resetAccent.json.profile.accent_color, resetAccent.json.profile.avatar_color, "reset accent falls back to avatar color");

    // Validation errors never change stored data.
    const badBodies = [
      [{}, "no change"],
      [{ bio: "ب".repeat(191) }, "bio too long"],
      [{ custom_status: "a".repeat(81) }, "status too long"],
      [{ bio: "bad\u0000bio" }, "bio control character"],
      [{ custom_status: "two\nlines" }, "status newline"],
      [{ accent_color: "red" }, "bad accent word"],
      [{ accent_color: "#12345" }, "bad accent hex length"],
      [{ presence: "away" }, "bad presence"],
      [{ display_name: "   " }, "blank display name"],
      [{ display_name: "x".repeat(33) }, "display name too long"],
    ];
    for (const [body, label] of badBodies) {
      const r = await patchProfileAs(tokens.alice, body);
      assertEqual(r.status, 400, `${label} must be rejected: ${r.text}`);
      assert(typeof r.json?.error === "string" && r.json.error.length > 0, `${label} returns an error message`);
      assert(!r.text.includes("files\\") && !r.text.includes("internal_name"), `${label} must not expose internals`);
    }
    const still = (await apiJson(BASE, "/api/profile", { token: tokens.alice })).json.profile;
    assertEqual(still.display_name, "Alice", "failed validation leaves display name");
    assertEqual(still.bio, "", "failed validation leaves bio");
    assertEqual(still.custom_status, "", "failed validation leaves status");
    assertEqual(still.presence, "online", "failed validation leaves presence");
    assertEqual(still.accent_color, still.avatar_color, "failed validation leaves accent");

    // Privilege escalation through profile PATCH is impossible.
    const escalate = await patchProfileAs(tokens.alice, {
      badges: [{ id: "fake", name: "Fake" }],
      role: "owner",
      rank: 100,
      is_owner: true,
    });
    assertEqual(escalate.status, 400, "only unknown fields counts as no change");
    const pub = await apiJson(BASE, `/api/users/${ids.alice}/profile`, { token: tokens.bob });
    assertEqual(pub.status, 200, `public profile: ${pub.text}`);
    assertEqual(pub.json.profile.role, "member", "role stays member");
    assertEqual(pub.json.profile.rank, 0, "rank stays 0");
    assertEqual(pub.json.profile.is_owner, false, "not owner");
    assertEqual(pub.json.profile.badges.length, 0, "no badges injected");
    assert(!("privacy" in pub.json.profile) && !("password_hash" in pub.json.profile), "public profile has no private fields");
    assertEqual((await apiJson(BASE, "/api/users/does-not-exist/profile", { token: tokens.bob })).status, 404, "unknown user profile 404");
    assertEqual((await apiJson(BASE, "/api/users/siow-music-bot/profile", { token: tokens.bob })).status, 404, "bot hidden from profiles");

    // Members and moderators cannot manage badges; admins cannot target self/owner.
    const denied = await apiJson(BASE, "/api/badges", {
      method: "POST",
      token: tokens.alice,
      body: { name: "Hacker", icon: "star", color: "#ff0000" },
    });
    assertEqual(denied.status, 403, "member cannot create badges");
    assertEqual((await apiJson(BASE, "/api/badges/any", { method: "PATCH", token: tokens.alice, body: { name: "Nope" } })).status, 403, "member cannot edit badges");
    assertEqual((await apiJson(BASE, "/api/badges/any", { method: "DELETE", token: tokens.alice })).status, 403, "member cannot delete badges");
    assertEqual((await apiJson(BASE, `/api/users/${ids.bob}/badges/any`, { method: "PUT", token: tokens.alice })).status, 403, "member cannot assign badges");
    assertEqual((await apiJson(BASE, "/api/badges", { token: tokens.alice })).status, 200, "members may read the badge library");
    assertEqual(
      (await apiJson(BASE, `/api/users/${ids.dave}/badges/any`, { method: "PUT", token: tokens.dave })).status,
      403,
      "administrator cannot assign badges to self"
    );
    assertEqual(
      (await apiJson(BASE, `/api/users/${ids.owner}/badges/any`, { method: "PUT", token: tokens.dave })).status,
      403,
      "administrator cannot assign badges to the owner"
    );
    assertEqual(
      (await apiJson(BASE, `/api/users/${ids.dave}/badges/any`, { method: "DELETE", token: tokens.dave })).status,
      403,
      "administrator cannot remove own badges"
    );

    // Malicious / corrupt / animated uploads are rejected with no internal leakage.
    const badUploads = [
      ["html.png", "image/png", Buffer.from("<html><script>alert(1)</script></html>")],
      ["svg.png", "image/png", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>')],
      ["gif.png", "image/png", Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0x3b])],
      ["animated.png", "image/png", animatedPngStub()],
      ["animated.webp", "image/webp", animatedWebpStub()],
      ["corrupt.jpg", "image/jpeg", Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 3])],
      ["corrupt.webp", "image/webp", Buffer.from("RIFF\x10\x00\x00\x00WEBPgarbagegarbage", "latin1")],
      ["empty.png", "image/png", Buffer.alloc(0)],
      ["random.bin", "application/octet-stream", Buffer.from([0, 1, 2, 3, 4])],
    ];
    for (const [name, mime, buffer] of badUploads) {
      const r = await apiUpload("/api/profile/avatar", tokens.alice, { name, mime, buffer });
      assertEqual(r.status, 400, `${name} must be rejected: ${r.text}`);
      assert(typeof r.json?.error === "string" && r.json.error.length > 0, `${name} returns an error message`);
      assert(!/files[\\/]|internal_name/i.test(r.text), `${name} response must not leak storage internals`);
    }
    const animated = await apiUpload("/api/profile/avatar", tokens.alice, {
      name: "anim2.webp",
      mime: "image/webp",
      buffer: animatedWebpStub(),
    });
    assert(/animated/i.test(animated.json.error), "animated WebP error mentions animation");
    const oversized = await apiUpload("/api/profile/avatar", tokens.alice, {
      name: "big.png",
      mime: "image/png",
      buffer: Buffer.alloc(4 * 1024 * 1024 + 4096, 0x41),
    });
    assertEqual(oversized.status, 413, `oversized avatar rejected with 413: ${oversized.text}`);
    const afterUploads = (await apiJson(BASE, "/api/profile", { token: tokens.alice })).json.profile;
    assertEqual(afterUploads.avatar_url ?? null, null, "failed uploads never set an avatar");
    assertEqual(afterUploads.banner_url ?? null, null, "failed uploads never set a banner");
    const badDelete = await apiJson(BASE, "/api/profile/avatar", { method: "DELETE", token: "bogus-token" });
    assertEqual(badDelete.status, 401, "invalid token rejected on profile delete");

    // A genuinely transparent PNG avatar keeps its alpha and is served as PNG (512x512).
    const alphaUpload = await apiUpload("/api/profile/avatar", tokens.bob, {
      name: "alpha.png",
      mime: "image/png",
      buffer: transparentPng(),
    });
    assertEqual(alphaUpload.status, 200, `transparent avatar upload: ${alphaUpload.text}`);
    const alphaUrl = alphaUpload.json?.profile?.avatar_url;
    assert(typeof alphaUrl === "string" && alphaUrl.startsWith(`/api/profile-images/${ids.bob}/avatar?v=`), `alpha avatar url: ${alphaUrl}`);
    const alphaRaw = await apiRaw(alphaUrl, tokens.bob);
    assertEqual(alphaRaw.status, 200, "alpha avatar served");
    assertEqual(alphaRaw.contentType, "image/png", "transparent avatar stays PNG");
    assertEqual(alphaRaw.buffer.readUInt32BE(16), 512, "alpha avatar width 512");
    assertEqual(alphaRaw.buffer.readUInt32BE(20), 512, "alpha avatar height 512");
    assertEqual((await apiJson(BASE, "/api/profile/avatar", { method: "DELETE", token: tokens.bob })).status, 200, "remove alpha avatar");
    assertEqual((await apiRaw(alphaUrl, tokens.bob)).status, 404, "removed alpha avatar is gone");
    assertEqual((await apiJson(BASE, "/api/profile", { token: tokens.bob })).json.profile.avatar_url ?? null, null, "Bob has no avatar after cleanup");

    return "auth, validation, privilege & upload rejection verified";
  });

  // =========================================================== 2. browser pages
  browser = await launchBrowser({ headless: process.env.SIOW_HEADED ? false : true });
  pages.A = await makePage("A-alice", aliceLogin, "en");
  pages.B = await makePage("B-bob", bobLogin, "en");
  pages.C = await makePage("C-carol", carolLogin, "fa");
  pages.O = await makePage("O-owner", ownerLogin, "en");
  pages.D = await makePage("D-dave", daveLogin, "en");

  const pageA = pages.A;
  const pageB = pages.B;
  const pageC = pages.C;
  const pageO = pages.O;
  const pageD = pages.D;

  // =========================================================== 2. baseline + editor open/guard
  await step("EN LTR baseline, self card from dock, editor from card & settings, validation + unsaved-changes guard", async () => {
    assertEqual(await pageA.evaluate(() => document.documentElement.lang), "en", "page A lang is en");
    assertEqual(await pageA.evaluate(() => document.documentElement.dir), "ltr", "page A dir is ltr");
    await waitFor(async () => (await pageA.locator(".member-row").count()) >= 5, "Alice sees all 5 members", 8000);

    // Self card via user-dock avatar.
    await pageA.locator(".user-dock-avatar-btn").click();
    const host = await waitCard(pageA, "alice");
    assertEqual((await host.locator(".profile-card-display").innerText()).trim(), "Alice", "self card display name");
    assertEqual((await host.locator('[data-testid="profile-presence"]').innerText()).trim(), "Online", "self card presence label");
    assertEqual((await host.locator(".profile-role-chip").getAttribute("data-role")), "member", "self card role chip");
    assertEqual((await host.locator(".profile-role-chip").innerText()).trim(), "Member", "self card localized role");
    assert((await host.locator('[data-testid="profile-card-joined"]').innerText()).includes("Member since"), "joined date localized");
    assertEqual(await host.locator(".profile-card-status").count(), 0, "no status before edit");
    assertEqual(await host.locator(".profile-card-bio").count(), 0, "no bio before edit");
    assertEqual(await host.locator(".profile-card-actions button").count(), 1, "self card only offers edit");
    assertEqual((await host.locator(".profile-card-actions button").innerText()).trim(), "Edit profile", "self action label");
    await shot(pageA, "self-card-initial-en");
    await pageA.keyboard.press("Escape");
    await pageA.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });

    // Open editor from the self card action.
    await pageA.locator(".user-dock-name-btn").click();
    await waitCard(pageA, "alice");
    await pageA.locator('.profile-card-host .profile-card-actions button.btn-primary').click();
    await pageA.locator('[data-testid="profile-editor"]').waitFor({ timeout: 8000 });
    await pageA.locator("#profile-display-name").waitFor({ timeout: 8000 });
    const preview = pageA.locator(".profile-editor-preview .profile-card");
    assertEqual((await preview.locator(".profile-card-display").innerText()).trim(), "Alice", "live preview initial name");
    assertEqual((await pageA.locator(".profile-editor-preview .profile-card-username").innerText()).trim(), "@alice", "preview username ltr");
    assertEqual(await pageA.locator('[data-testid="profile-save"]').isDisabled(), true, "save disabled with no changes");
    assert((await pageA.locator(".profile-dirty-hint").innerText()).includes("No changes yet"), "clean hint shown");
    assert(await pageA.locator("#profile-privacy-bio").isChecked(), "bio privacy defaults on");
    assert(await pageA.locator("#profile-privacy-status").isChecked(), "status privacy defaults on");
    assert(await pageA.locator("#profile-privacy-activity").isChecked(), "activity privacy defaults on");
    assert(await pageA.locator("#profile-privacy-voice").isChecked(), "voice privacy defaults on");
    assertEqual(await pageA.locator('[data-presence="online"]').getAttribute("aria-checked"), "true", "default presence online");

    // Validation: blank display name.
    await pageA.locator("#profile-display-name").fill("   ");
    assertEqual(await pageA.locator('[data-testid="profile-save"]').isEnabled(), true, "save enabled when dirty");
    assert((await pageA.locator(".profile-dirty-hint").innerText()).includes("Unsaved changes"), "dirty hint shown");
    await pageA.locator('[data-testid="profile-save"]').click();
    await pageA.locator('[data-testid="profile-editor-error"]').waitFor({ timeout: 4000 });
    assertEqual(
      (await pageA.locator('[data-testid="profile-editor-error"]').innerText()).trim(),
      "Display name must be 1 to 32 characters.",
      "blank display name validation message"
    );
    assert((await preview.locator(".profile-card-display").innerText()).trim().length > 0, "preview keeps a fallback name");
    await pageA.locator('[data-testid="profile-editor"]').waitFor({ timeout: 3000 });

    // Validation: bad accent hex.
    await pageA.locator("#profile-display-name").fill("Alice");
    await pageA.locator("#profile-accent-hex").fill("red");
    assert((await pageA.locator(".accent-custom-row .field-error").innerText()).includes("Accent color must be a hex color"), "inline accent error shown");
    await pageA.locator('[data-testid="profile-save"]').click();
    assert((await pageA.locator('[data-testid="profile-editor-error"]').innerText()).includes("Accent color must be a hex color"), "accent validation blocks save");

    // Unsaved-changes protection: cancel -> keep editing -> Escape -> discard.
    await pageA.locator('[data-testid="profile-cancel"]').click();
    await pageA.locator('[data-testid="profile-discard-bar"]').waitFor({ timeout: 4000 });
    assert((await pageA.locator('[data-testid="profile-discard-bar"]').innerText()).includes("unsaved changes"), "discard bar warns");
    await pageA.locator('[data-testid="profile-keep-editing"]').click();
    await pageA.locator('[data-testid="profile-discard-bar"]').waitFor({ state: "detached", timeout: 4000 });
    assert(await pageA.locator('[data-testid="profile-editor"]').isVisible(), "editor stays open after keep editing");
    await pageA.keyboard.press("Escape");
    await pageA.locator('[data-testid="profile-discard-bar"]').waitFor({ timeout: 4000 });
    await pageA.locator('[data-testid="profile-discard"]').click();
    await pageA.locator('[data-testid="profile-editor"]').waitFor({ state: "detached", timeout: 6000 });
    const unchanged = (await apiJson(BASE, "/api/profile", { token: tokens.alice })).json.profile;
    assertEqual(unchanged.display_name, "Alice", "discarded edits never reached the server");
    assertEqual(unchanged.accent_color, unchanged.avatar_color, "discarded accent never reached the server");

    // Open via Settings -> Account -> Edit profile; clean cancel closes without a prompt.
    await openSettings(pageA);
    await pageA.locator(".settings-account").waitFor({ timeout: 6000 });
    await pageA.locator('[data-testid="settings-edit-profile"]').click();
    await pageA.locator(".settings-account").waitFor({ state: "detached", timeout: 6000 });
    await pageA.locator('[data-testid="profile-editor"]').waitFor({ timeout: 8000 });
    await pageA.locator("#profile-display-name").waitFor({ timeout: 6000 });
    assertEqual(await pageA.locator("#profile-display-name").inputValue(), "Alice", "editor hydrated from clean profile");
    await pageA.locator('[data-testid="profile-cancel"]').click();
    await pageA.locator('[data-testid="profile-editor"]').waitFor({ state: "detached", timeout: 6000 });
    assertEqual(await pageA.locator('[data-testid="profile-discard-bar"]').count(), 0, "clean close has no discard prompt");

    return "self card, editor, validation and guard verified";
  });

  // =========================================================== 3. edit text/status/bio/accent/presence
  await step("Profile editor EN: live preview, text/status/bio/accent/presence save, realtime update seen by Bob", async () => {
    await openEditorFromDock(pageA);
    const preview = pageA.locator(".profile-editor-preview .profile-card");

    await pageA.locator("#profile-display-name").fill("Alice Aria");
    await pageA.locator("#profile-status").fill("Building Siow ✨");
    await pageA.locator("#profile-bio").fill("Line one\nLine two — hello!");
    await pageA.locator("#profile-accent-hex").fill("#12ab34");
    await pageA.locator("#profile-accent-hex").blur();
    await pageA.locator('[data-presence="idle"]').click();

    // Live preview reflects every draft field before save.
    assertEqual((await preview.locator(".profile-card-display").innerText()).trim(), "Alice Aria", "preview display name");
    assertEqual((await preview.locator('[data-testid="profile-card-status"]').innerText()).trim(), "Building Siow ✨", "preview custom status");
    assert((await preview.locator('[data-testid="profile-card-bio"]').innerText()).includes("Line one"), "preview bio line one");
    assert((await preview.locator('[data-testid="profile-card-bio"]').innerText()).includes("Line two — hello!"), "preview bio line two");
    assertEqual((await preview.locator('[data-testid="profile-presence"]').innerText()).trim(), "Idle", "preview presence label");
    assertEqual(await preview.locator('[data-testid="profile-presence"] .presence-dot-inline').getAttribute("class"), "presence-dot-inline presence-idle", "preview presence dot");
    const previewAccent = await preview.locator(".profile-card-status-dot").evaluate((el) => getComputedStyle(el).backgroundColor);
    assertEqual(previewAccent, "rgb(18, 171, 52)", "preview accent colour");
    const previewBannerBg = await preview.locator(".profile-card-banner").evaluate((el) => getComputedStyle(el).backgroundImage);
    assert(previewBannerBg.includes("rgb(18, 171, 52)"), `preview banner uses accent: ${previewBannerBg}`);
    assertEqual((await pageA.locator(".profile-char-count").first().innerText()).trim(), "10/32", "display name char counter updates live");
    assertEqual(await pageA.locator('[data-testid="profile-save"]').isEnabled(), true, "save enabled");
    await shot(pageA, "editor-en-live-preview");

    await saveEditor(pageA);
    await waitFor(async () => (await pageA.locator(".toast-success .toast-text").allInnerTexts()).some((t) => t.includes("Profile updated.")), "saved toast", 4000, 60);

    const saved = (await apiJson(BASE, "/api/profile", { token: tokens.alice })).json.profile;
    assertEqual(saved.display_name, "Alice Aria", "API display name saved");
    assertEqual(saved.custom_status, "Building Siow ✨", "API status saved");
    assertEqual(saved.bio, "Line one\nLine two — hello!", "API bio saved");
    assertEqual(saved.accent_color, "#12ab34", "API accent normalized & saved");
    assertEqual(saved.presence, "idle", "API presence saved");

    // Self card shows the saved profile.
    await pageA.locator(".user-dock-name-btn").click();
    const host = await waitCard(pageA, "alice");
    assertEqual((await host.locator(".profile-card-display").innerText()).trim(), "Alice Aria", "card display name after save");
    assertEqual((await host.locator('[data-testid="profile-card-status"]').innerText()).trim(), "Building Siow ✨", "card status after save");
    assert((await host.locator('[data-testid="profile-card-bio"]').innerText()).includes("Line two — hello!"), "card bio after save");
    assertEqual((await host.locator('[data-testid="profile-presence"]').innerText()).trim(), "Idle", "card presence after save");
    assertEqual(
      await host.locator(".profile-card-status-dot").evaluate((el) => getComputedStyle(el).backgroundColor),
      "rgb(18, 171, 52)",
      "card accent dot colour"
    );
    await shot(pageA, "self-card-edited-en");
    await pageA.keyboard.press("Escape");
    await pageA.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });

    // Bob's member list updates in real time over WS (no reload).
    await waitFor(
      async () => (await memberRow(pageB, ids.alice).locator(".member-name").innerText()).trim() === "Alice Aria",
      "Bob's member list shows Alice Aria in realtime",
      8000,
      80
    );

    // Public profile (Bob's view) carries the display fields and no private fields.
    const pub = await apiJson(BASE, `/api/users/${ids.alice}/profile`, { token: tokens.bob });
    assertEqual(pub.status, 200, "public profile ok");
    assertEqual(pub.json.profile.display_name, "Alice Aria", "public display name");
    assertEqual(pub.json.profile.custom_status, "Building Siow ✨", "public status");
    assertEqual(pub.json.profile.bio, "Line one\nLine two — hello!", "public bio");
    assertEqual(pub.json.profile.accent_color, "#12ab34", "public accent");
    assertEqual(pub.json.profile.presence, "idle", "public presence");
    assertEqual(pub.json.profile.role, "member", "public role");
    assert(typeof pub.json.profile.created_at === "string", "public created_at present");
    assert(!("privacy" in pub.json.profile), "public profile omits privacy");
    assert(!("password_hash" in pub.json.profile), "public profile omits password hash");

    return "saved + realtime member list confirmed";
  });

  // =========================================================== 4. avatar & banner images
  await step("Avatar & banner: invalid file rejection, crop zoom/pan, live preview, upload, remove/undo, replace, cleanup", async () => {
    // Generate real image fixtures with the browser canvas.
    fixtures.avatarPng = await makeImage(pageA, { width: 800, height: 600, type: "image/png", name: "avatar-source.png", variant: "avatar" });
    fixtures.bannerJpg = await makeImage(pageA, { width: 1600, height: 800, type: "image/jpeg", name: "banner-source.jpg", variant: "banner" });
    fixtures.bannerWebp = await makeImage(pageA, { width: 900, height: 450, type: "image/webp", name: "banner-replace.webp", variant: "banner" });
    fixtures.avatarPng2 = await makeImage(pageA, { width: 640, height: 640, type: "image/png", name: "avatar-again.png", variant: "avatar" });
    assert(fixtures.avatarPng.mime === "image/png", "fixture is PNG");
    assert(fixtures.bannerJpg.mime === "image/jpeg", "fixture is JPEG");
    assert(fixtures.bannerWebp.mime === "image/webp", "fixture is WebP");
    const gifPath = path.join(fixturesDir, "client-bad.gif");
    fs.writeFileSync(gifPath, Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0x3b]));
    const fakePngPath = path.join(fixturesDir, "client-fake.png");
    fs.writeFileSync(fakePngPath, Buffer.from("this is definitely not a png"));
    const bigPath = path.join(fixturesDir, "client-big.png");
    fs.writeFileSync(bigPath, Buffer.alloc(4 * 1024 * 1024 + 2048, 0x42));

    await openEditorFromDock(pageA);
    const avatarField = pageA.locator('[data-testid="profile-image-avatar"]');
    const bannerField = pageA.locator('[data-testid="profile-image-banner"]');
    const errBox = pageA.locator('[data-testid="profile-editor-error"]');

    // Client-side rejection: wrong MIME, corrupt image, oversized file.
    await pageA.locator('[data-testid="profile-avatar-input"]').setInputFiles(gifPath);
    await errBox.waitFor({ timeout: 5000 });
    assert((await errBox.innerText()).includes("Unsupported or damaged image"), "GIF rejected client-side");
    assertEqual(await avatarField.locator(".crop-stage").count(), 0, "no crop stage for rejected GIF");

    await pageA.locator('[data-testid="profile-avatar-input"]').setInputFiles(fakePngPath);
    await waitFor(async () => (await errBox.innerText()).includes("Unsupported or damaged image"), "corrupt PNG rejected client-side", 4000, 60);
    assertEqual(await avatarField.locator(".crop-stage").count(), 0, "no crop stage for corrupt PNG");

    await pageA.locator('[data-testid="profile-avatar-input"]').setInputFiles(bigPath);
    await waitFor(async () => (await errBox.innerText()).includes("Image is too large"), "oversized file rejected client-side", 5000, 60);
    assertEqual(await avatarField.locator(".crop-stage").count(), 0, "no crop stage for oversized file");
    assertEqual(
      await pageA.locator('[data-testid="profile-save"]').isDisabled(),
      true,
      "rejected image selections leave the draft clean"
    );

    // Valid avatar PNG -> crop stage + live preview + zoom/drag/reset.
    await pageA.locator('[data-testid="profile-avatar-input"]').setInputFiles(fixtures.avatarPng.path);
    const avatarStage = avatarField.locator(".crop-stage");
    await avatarStage.waitFor({ timeout: 6000 });
    await avatarField.locator(".crop-stage img").waitFor({ timeout: 6000 });
    assertEqual(await errBox.count(), 0, "error cleared after valid image");
    const avatarSlider = avatarField.locator('input[type="range"]');
    assertEqual(await avatarSlider.getAttribute("min"), "1", "avatar zoom min");
    assertEqual(await avatarSlider.getAttribute("max"), "3", "avatar zoom max");
    const avatarImg = avatarField.locator(".crop-stage img");
    const avatarWidth1 = await avatarImg.evaluate((el) => parseFloat(el.style.width));
    await setRangeTo(pageA, avatarSlider, 1.5);
    await waitFor(async () => Math.abs((await avatarImg.evaluate((el) => parseFloat(el.style.width))) - avatarWidth1 * 1.5) < 1, "avatar zoom scales stage image", 3000, 50);
    const avatarPosBefore = await avatarImg.evaluate((el) => `${el.style.left}|${el.style.top}`);
    await dragBy(pageA, avatarStage, 34, 0);
    await waitFor(async () => (await avatarImg.evaluate((el) => `${el.style.left}|${el.style.top}`)) !== avatarPosBefore, "dragging pans the avatar crop", 3000, 50);
    const previewAvatarImg = pageA.locator(".profile-editor-preview .profile-preview-avatar-crop img");
    await previewAvatarImg.waitFor({ timeout: 4000 });
    assert((await previewAvatarImg.evaluate((el) => parseFloat(el.style.width))) > 84, "preview avatar crop image is scaled to cover");
    assert((await avatarField.innerText()).includes("avatar-source.png"), "crop shows selected filename");
    assert((await avatarField.innerText()).includes("Drag the image to reposition"), "crop hint visible");

    // Reset staged image, then pick again.
    await avatarField.locator("button", { hasText: /^Reset$/ }).click();
    await avatarStage.waitFor({ state: "detached", timeout: 4000 });
    assertEqual(await avatarField.locator(".crop-stage").count(), 0, "reset clears staged avatar");
    await pageA.locator('[data-testid="profile-avatar-input"]').setInputFiles(fixtures.avatarPng.path);
    await avatarField.locator(".crop-stage img").waitFor({ timeout: 6000 });
    await setRangeTo(pageA, avatarField.locator('input[type="range"]'), 1.4);
    await dragBy(pageA, avatarField.locator(".crop-stage"), 28, 0);

    // Valid banner JPEG -> crop stage + live preview + zoom/drag.
    await pageA.locator('[data-testid="profile-banner-input"]').setInputFiles(fixtures.bannerJpg.path);
    const bannerStage = bannerField.locator(".crop-stage");
    await bannerStage.waitFor({ timeout: 6000 });
    await bannerField.locator(".crop-stage img").waitFor({ timeout: 6000 });
    const bannerSlider = bannerField.locator('input[type="range"]');
    const bannerImg = bannerField.locator(".crop-stage img");
    const bannerWidth1 = await bannerImg.evaluate((el) => parseFloat(el.style.width));
    await setRangeTo(pageA, bannerSlider, 2.0);
    await waitFor(async () => Math.abs((await bannerImg.evaluate((el) => parseFloat(el.style.width))) - bannerWidth1 * 2) < 1.5, "banner zoom scales stage image", 3000, 50);
    const bannerPosBefore = await bannerImg.evaluate((el) => `${el.style.left}|${el.style.top}`);
    await dragBy(pageA, bannerStage, 0, 22);
    await waitFor(async () => (await bannerImg.evaluate((el) => `${el.style.left}|${el.style.top}`)) !== bannerPosBefore, "dragging pans the banner crop", 3000, 50);
    await pageA.locator(".profile-editor-preview .profile-preview-banner-crop").waitFor({ timeout: 4000 });
    assert((await bannerField.innerText()).includes("banner-source.jpg"), "banner crop shows selected filename");
    assert((await pageA.locator(".profile-editor-preview .profile-card-display").innerText()).trim() === "Alice Aria", "preview keeps text while cropping");
    await pageA.locator(".profile-editor-grid").evaluate((el) => {
      el.scrollTop = 0;
    });
    await shot(pageA, "editor-en-image-crops");

    // Save -> both images uploaded and processed server-side.
    await saveEditor(pageA, 30000);
    const afterUpload = (await apiJson(BASE, "/api/profile", { token: tokens.alice })).json.profile;
    const avatarUrl1 = afterUpload.avatar_url;
    const bannerUrl1 = afterUpload.banner_url;
    assert(typeof avatarUrl1 === "string" && avatarUrl1.startsWith(`/api/profile-images/${ids.alice}/avatar?v=`), `avatar url: ${avatarUrl1}`);
    assert(typeof bannerUrl1 === "string" && bannerUrl1.startsWith(`/api/profile-images/${ids.alice}/banner?v=`), `banner url: ${bannerUrl1}`);
    assert(!avatarUrl1.includes("files") && !bannerUrl1.includes("files"), "profile URLs expose no storage path");
    const rawAvatar = await apiRaw(avatarUrl1, tokens.bob);
    assertEqual(rawAvatar.status, 200, "avatar served with cross-user auth");
    assertEqual(rawAvatar.contentType, "image/jpeg", "processed opaque avatar is normalized to JPEG");
    const rawBanner = await apiRaw(bannerUrl1, tokens.bob);
    assertEqual(rawBanner.status, 200, "banner served with cross-user auth");
    assertEqual(rawBanner.contentType, "image/jpeg", "processed banner is JPEG");

    // Self card renders authenticated images at the processed dimensions.
    await pageA.locator(".user-dock-avatar-btn").click();
    const hostA = await waitCard(pageA, "alice");
    const avatarSrc = await hostA.locator(".profile-card-avatar img.avatar-img").getAttribute("src");
    const bannerSrc = await hostA.locator("img.profile-card-banner-img").getAttribute("src");
    assert(avatarSrc.includes(`/api/profile-images/${ids.alice}/avatar?v=`) && avatarSrc.includes("token="), "card avatar src authenticated");
    assert(bannerSrc.includes(`/api/profile-images/${ids.alice}/banner?v=`) && bannerSrc.includes("token="), "card banner src authenticated");
    await waitFor(async () => {
      const a = await hostA.locator(".profile-card-avatar img.avatar-img").evaluate((el) => el.complete && el.naturalWidth);
      const b = await hostA.locator("img.profile-card-banner-img").evaluate((el) => el.complete && el.naturalWidth);
      return a === 512 && b === 1200;
    }, "self card loads 512x512 avatar and 1200x400 banner", 8000, 80);
    assertEqual(await hostA.locator(".profile-card-avatar img.avatar-img").evaluate((el) => el.naturalHeight), 512, "avatar height 512");
    assertEqual(await hostA.locator("img.profile-card-banner-img").evaluate((el) => el.naturalHeight), 400, "banner height 400");
    await shot(pageA, "self-card-images-en");
    await pageA.keyboard.press("Escape");
    await pageA.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });

    // Bob sees the new avatar in the member list in realtime and loads both images.
    await waitFor(
      async () => {
        const src = await memberRow(pageB, ids.alice).locator("img.avatar-img").getAttribute("src").catch(() => null);
        return Boolean(src && src.includes(`/api/profile-images/${ids.alice}/avatar?v=`));
      },
      "Bob's member list shows Alice's new avatar in realtime",
      8000,
      100
    );
    await memberRow(pageB, ids.alice).locator(".member-avatar-btn").click();
    const hostB = await waitCard(pageB, "alice");
    const bobBannerSrc = await hostB.locator("img.profile-card-banner-img").getAttribute("src");
    const loadAvatarB = await imageLoaded(pageB, await hostB.locator(".profile-card-avatar img.avatar-img").getAttribute("src"));
    const loadBannerB = await imageLoaded(pageB, bobBannerSrc);
    assertEqual(JSON.stringify(loadAvatarB), JSON.stringify({ ok: true, w: 512, h: 512 }), "Bob loads Alice's 512x512 avatar");
    assertEqual(JSON.stringify(loadBannerB), JSON.stringify({ ok: true, w: 1200, h: 400 }), "Bob loads Alice's 1200x400 banner");
    await closeCardIfOpen(pageB);

    // Reopen editor: saved thumbnails, remove -> undo -> remove & save.
    await openEditorFromDock(pageA);
    const avatarField2 = pageA.locator('[data-testid="profile-image-avatar"]');
    const bannerField2 = pageA.locator('[data-testid="profile-image-banner"]');
    await avatarField2.locator(".profile-image-saved img.avatar-img").waitFor({ timeout: 5000 });
    await bannerField2.locator("img.profile-banner-thumb").waitFor({ timeout: 5000 });
    await pageA.locator('[data-testid="profile-avatar-remove-btn"]').click();
    await avatarField2.locator('[data-testid="profile-avatar-removed"]').waitFor({ timeout: 4000 });
    assert((await avatarField2.innerText()).includes("will be removed when you save"), "remove placeholder explains save-time removal");
    await avatarField2.locator("button", { hasText: "Undo remove" }).click();
    await avatarField2.locator(".profile-image-saved img.avatar-img").waitFor({ timeout: 4000 });
    await pageA.locator('[data-testid="profile-avatar-remove-btn"]').click();
    await avatarField2.locator('[data-testid="profile-avatar-removed"]').waitFor({ timeout: 4000 });
    await saveEditor(pageA);
    const afterRemove = (await apiJson(BASE, "/api/profile", { token: tokens.alice })).json.profile;
    assertEqual(afterRemove.avatar_url ?? null, null, "avatar removed after save");
    assertEqual(afterRemove.banner_url, bannerUrl1, "banner kept when only avatar removed");
    assertEqual((await apiRaw(avatarUrl1, tokens.alice)).status, 404, "old avatar URL returns 404 after removal");
    await pageA.locator(".user-dock-avatar-btn").click();
    const hostA2 = await waitCard(pageA, "alice");
    assertEqual(await hostA2.locator(".profile-card-avatar img.avatar-img").count(), 0, "self card falls back to initials after avatar removal");
    assertEqual(await hostA2.locator("img.profile-card-banner-img").count(), 1, "banner still shown on self card");
    await closeCardIfOpen(pageA);

    // Re-upload avatar + replace banner with a WebP; both normalize/cleanup properly.
    await openEditorFromDock(pageA);
    const avatarField3 = pageA.locator('[data-testid="profile-image-avatar"]');
    const bannerField3 = pageA.locator('[data-testid="profile-image-banner"]');
    assert((await avatarField3.innerText()).includes("No image set."), "editor shows empty avatar after removal");
    await bannerField3.locator("img.profile-banner-thumb").waitFor({ timeout: 5000 });
    await pageA.locator('[data-testid="profile-avatar-input"]').setInputFiles(fixtures.avatarPng2.path);
    await avatarField3.locator(".crop-stage img").waitFor({ timeout: 6000 });
    await pageA.locator('[data-testid="profile-banner-input"]').setInputFiles(fixtures.bannerWebp.path);
    await bannerField3.locator(".crop-stage img").waitFor({ timeout: 6000 });
    await setRangeTo(pageA, bannerField3.locator('input[type="range"]'), 1.3);
    await saveEditor(pageA, 30000);
    const afterReplace = (await apiJson(BASE, "/api/profile", { token: tokens.alice })).json.profile;
    const avatarUrl2 = afterReplace.avatar_url;
    const bannerUrl2 = afterReplace.banner_url;
    assert(typeof avatarUrl2 === "string" && avatarUrl2.startsWith(`/api/profile-images/${ids.alice}/avatar?v=`) && avatarUrl2 !== avatarUrl1, "new avatar URL");
    assert(typeof bannerUrl2 === "string" && bannerUrl2.startsWith(`/api/profile-images/${ids.alice}/banner?v=`) && bannerUrl2 !== bannerUrl1, "new banner URL");
    assertEqual((await apiRaw(bannerUrl1, tokens.alice)).status, 404, "replaced banner URL returns 404");
    const rawBanner2 = await apiRaw(bannerUrl2, tokens.alice);
    assertEqual(rawBanner2.status, 200, "new banner served");
    assertEqual(rawBanner2.contentType, "image/jpeg", "WebP banner normalized to JPEG");
    const rawAvatar2 = await apiRaw(avatarUrl2, tokens.alice);
    assertEqual(rawAvatar2.status, 200, "new avatar served");
    assertEqual(rawAvatar2.contentType, "image/jpeg", "opaque avatar normalized to JPEG at 512x512");
    // Verify processed dimensions via the browser image decoder.
    await pageA.locator(".user-dock-avatar-btn").click();
    const hostA3 = await waitCard(pageA, "alice");
    const dimsA = await imageLoaded(pageA, await hostA3.locator(".profile-card-avatar img.avatar-img").getAttribute("src"));
    const dimsB = await imageLoaded(pageA, await hostA3.locator("img.profile-card-banner-img").getAttribute("src"));
    assertEqual(JSON.stringify(dimsA), JSON.stringify({ ok: true, w: 512, h: 512 }), "final avatar is 512x512");
    assertEqual(JSON.stringify(dimsB), JSON.stringify({ ok: true, w: 1200, h: 400 }), "final banner is 1200x400");
    await closeCardIfOpen(pageA);

    fixtures.urls = { avatarUrl1, bannerUrl1, avatarUrl2, bannerUrl2 };
    return "crop, upload, remove, undo, replace and cleanup verified";
  });

  // =========================================================== 5. Persian RTL
  await step("Persian RTL: Carol edits profile in FA, live preview, saved card, Bob sees updated name", async () => {
    assertEqual(await pageC.evaluate(() => document.documentElement.lang), "fa", "page C lang is fa");
    assertEqual(await pageC.evaluate(() => document.documentElement.dir), "rtl", "page C dir is rtl");

    await openEditorFromDock(pageC);
    assertEqual(await pageC.locator(".profile-editor-modal").evaluate((el) => getComputedStyle(el).direction), "rtl", "editor inherits RTL");
    assertEqual((await pageC.locator(".profile-editor-modal .modal-title").innerText()).trim(), "ویرایش پروفایل", "FA editor title");
    assertEqual((await pageC.locator(".profile-editor-preview .profile-card-username").evaluate((el) => getComputedStyle(el).direction)), "ltr", "username stays LTR in RTL layout");
    const preview = pageC.locator(".profile-editor-preview .profile-card");
    assertEqual((await preview.locator('[data-testid="profile-presence"]').innerText()).trim(), "آنلاین", "FA preview presence label");
    const editorText = await pageC.locator(".profile-editor-modal").innerText();
    assertNoRawKeys(editorText, "FA editor");
    assert(editorText.includes("پیش‌نمایش زنده") && editorText.includes("حریم خصوصی"), "FA editor sections localized");

    await pageC.locator("#profile-display-name").fill("کارول");
    await pageC.locator("#profile-status").fill("در حال ساخت");
    await pageC.locator("#profile-bio").fill("سلام از سیو");
    await pageC.locator("#profile-accent-hex").fill("#9b59b6");
    await pageC.locator("#profile-accent-hex").blur();
    await pageC.locator('[data-presence="dnd"]').click();
    assertEqual((await preview.locator(".profile-card-display").innerText()).trim(), "کارول", "FA preview display name");
    assertEqual((await preview.locator('[data-testid="profile-card-status"]').innerText()).trim(), "در حال ساخت", "FA preview status");
    assertEqual((await preview.locator('[data-testid="profile-presence"]').innerText()).trim(), "مزاحم نشوید", "FA preview presence");
    assertEqual(
      await preview.locator(".profile-card-status-dot").evaluate((el) => getComputedStyle(el).backgroundColor),
      "rgb(155, 89, 182)",
      "FA preview accent"
    );
    assertEqual((await pageC.locator('[data-testid="profile-save"]').innerText()).trim(), "ذخیره تغییرات", "FA save label");
    await shot(pageC, "editor-fa-rtl");
    await saveEditor(pageC);
    await waitFor(
      async () => (await pageC.locator(".toast-success .toast-text").allInnerTexts()).some((t) => t.includes("پروفایل به‌روزرسانی شد")),
      "FA saved toast",
      4000,
      60
    );

    await pageC.locator(".user-dock-name-btn").click();
    const hostC = await waitCard(pageC, "carol");
    assertEqual((await hostC.locator(".profile-card-display").innerText()).trim(), "کارول", "FA card display name");
    assertEqual((await hostC.locator('[data-testid="profile-card-status"]').innerText()).trim(), "در حال ساخت", "FA card status");
    assert((await hostC.locator('[data-testid="profile-card-bio"]').innerText()).includes("سلام از سیو"), "FA card bio");
    assertEqual((await hostC.locator('[data-testid="profile-presence"]').innerText()).trim(), "مزاحم نشوید", "FA card presence");
    assertEqual((await hostC.locator(".profile-role-chip").getAttribute("data-role")), "member", "FA card role id");
    assertEqual((await hostC.locator(".profile-role-chip").innerText()).trim(), "عضو", "FA card role label");
    assert((await hostC.locator('[data-testid="profile-card-joined"]').innerText()).includes("عضو از"), "FA joined date label");
    const cardTextC = await cardText(hostC);
    assertNoRawKeys(cardTextC, "FA profile card");
    await shot(pageC, "card-fa-rtl");
    await closeCardIfOpen(pageC);

    // Bob (EN viewer) sees Carol's updated display name and card in real time.
    await waitFor(
      async () => (await memberRow(pageB, ids.carol).locator(".member-name").innerText()).trim() === "کارول",
      "Bob's member list shows Carol's new Persian display name",
      8000,
      80
    );
    await memberRow(pageB, ids.carol).locator(".member-name").click();
    const hostCarolB = await waitCard(pageB, "carol");
    assertEqual((await hostCarolB.locator(".profile-card-display").innerText()).trim(), "کارول", "Bob's card shows Persian display name");
    assertEqual((await hostCarolB.locator(".profile-role-chip").innerText()).trim(), "Member", "EN viewer sees localized role");
    assertEqual((await hostCarolB.locator('[data-testid="profile-presence"]').innerText()).trim(), "Do Not Disturb", "EN viewer sees localized presence");
    await closeCardIfOpen(pageB);

    return "Persian RTL editor/card verified";
  });

  // =========================================================== 6. card entry points + actions
  await step("Profile cards from mention chips, member list, message author/avatar, dock; Message action fills composer", async () => {
    // Alice posts a message mentioning Bob and Carol.
    const sent = await apiJson(BASE, "/api/channels/general/messages", {
      method: "POST",
      token: tokens.alice,
      body: { content: `Welcome <@${ids.bob}> and <@${ids.carol}> — profile check`, client_id: "profile-e2e-mention-1" },
    });
    assertEqual(sent.status, 200, `send mention message: ${sent.text}`);
    const msgText = pageB.locator(".msg-text", { hasText: "profile check" }).last();
    await msgText.waitFor({ timeout: 8000 });

    // Mention chip -> anchored card.
    const carolMention = msgText.locator('button.mention-chip[title="@carol"]');
    await carolMention.waitFor({ timeout: 6000 });
    assertEqual((await carolMention.innerText()).trim(), "@کارول", "mention chip resolves live display name");
    await carolMention.click();
    const hostCarol = await waitCard(pageB, "carol");
    assertEqual((await hostCarol.locator(".profile-card-display").innerText()).trim(), "کارول", "mention card display name");
    assertEqual((await hostCarol.locator(".profile-role-chip").innerText()).trim(), "Member", "mention card role");
    assertEqual((await hostCarol.locator('[data-testid="profile-presence"]').innerText()).trim(), "Do Not Disturb", "mention card presence");
    const cardBox = await hostCarol.boundingBox();
    assert(cardBox && cardBox.x >= 0 && cardBox.y >= 0 && cardBox.x + cardBox.width <= 1361 && cardBox.y + cardBox.height <= 901, "card stays inside viewport");
    const chipBox = await carolMention.boundingBox();
    assert(chipBox && (cardBox.x >= chipBox.x + chipBox.width || cardBox.x + cardBox.width <= chipBox.x || cardBox.y >= chipBox.y + chipBox.height), "card is placed beside the anchor");
    await shot(pageB, "card-from-mention");
    await pageB.keyboard.press("Escape");
    await pageB.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });

    // Message author + avatar -> card.
    const aliceMsg = pageB.locator(".msg", { has: pageB.locator(".msg-text", { hasText: "profile check" }) }).filter({
      has: pageB.locator(".msg-author-btn", { hasText: "Alice Aria" }),
    });
    await aliceMsg.waitFor({ timeout: 6000 });
    assertEqual(await aliceMsg.locator(".msg-avatar img.avatar-img").count(), 1, "message avatar shows Alice's uploaded image");
    await aliceMsg.locator(".msg-author-btn").click();
    const hostByAuthor = await waitCard(pageB, "alice");
    assertEqual((await hostByAuthor.locator(".profile-card-display").innerText()).trim(), "Alice Aria", "author card display name");
    await pageB.mouse.click(3, 3);
    await pageB.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });
    await aliceMsg.locator(".msg-avatar-btn").click();
    const hostByAvatar = await waitCard(pageB, "alice");
    assert((await hostByAvatar.locator("img.profile-card-banner-img").count()) === 1, "avatar-click card shows banner");
    await pageB.keyboard.press("Escape");
    await pageB.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });

    // Member list -> card -> "Message" keeps the current writable text channel and inserts the mention token.
    await selectTextChannel(pageB, "media");
    await pageB.locator(".sidebar .channel.active .channel-name").waitFor({ timeout: 5000 });
    assertEqual((await pageB.locator(".sidebar .channel.active .channel-name").innerText()).trim(), "media", "Bob is on media");
    await memberRow(pageB, ids.alice).locator(".member-name").click();
    const hostMember = await waitCard(pageB, "alice");
    assertEqual((await hostMember.locator(".profile-card-display").innerText()).trim(), "Alice Aria", "member list card display");
    assertEqual((await hostMember.locator('[data-testid="profile-card-status"]').innerText()).trim(), "Building Siow ✨", "member list card status");
    assert((await hostMember.locator('[data-testid="profile-card-joined"]').innerText()).includes("Member since"), "member list card joined");
    const primary = hostMember.locator(".profile-card-actions button.btn-primary");
    assertEqual((await primary.innerText()).trim(), "Add Friend", "other member card primary action is Add Friend");
    const messageAction = hostMember.locator(".profile-card-actions button", { hasText: "Message" });
    assertEqual(await messageAction.count(), 1, "other member card offers Message");
    await shot(pageB, "card-from-member-list");
    await messageAction.click();
    await pageB.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });
    await waitFor(
      async () => (await pageB.locator("textarea.composer-input").inputValue()) === `<@${ids.alice}> `,
      "Message action inserts the mention token into the composer",
      8000,
      80
    );
    assertEqual((await pageB.locator(".sidebar .channel.active .channel-name").innerText()).trim(), "media", "Message action keeps the current writable text channel");
    await pageB.locator("textarea.composer-input").fill("");

    // Own dock -> self card -> Edit profile button, no Message/Go to voice.
    await pageB.locator(".user-dock-avatar-btn").click();
    const hostSelfB = await waitCard(pageB, "bob");
    assertEqual((await hostSelfB.locator(".profile-card-actions button").count()), 1, "self card has only Edit profile");
    assertEqual((await hostSelfB.locator(".profile-card-actions button.btn-primary").innerText()).trim(), "Edit profile", "self edit label");
    await closeCardIfOpen(pageB);

    return "mention, author, avatar, member-list and dock entry points + Message action verified";
  });

  // =========================================================== 7. voice room integration
  await step("Voice integration: voice participant entry points, activity on card, Go to voice, realtime leave", async () => {
    // Alice joins the Lounge voice room.
    await openVoiceRoom(pageA, "en");
    await joinVoice(pageA);

    // Bob (still on general) opens Alice's card -> voice activity appears live.
    await memberRow(pageB, ids.alice).locator(".member-avatar-btn").click();
    const hostB = await waitCard(pageB, "alice");
    await hostB.locator('[data-testid="profile-card-activity"]').waitFor({ timeout: 8000 });
    assertEqual((await hostB.locator('[data-testid="profile-card-activity"]').innerText()).trim(), "In voice: lounge", "card shows voice room activity");
    const goVoice = hostB.locator(".profile-card-actions button", { hasText: "Go to voice room" });
    assertEqual(await goVoice.count(), 1, "Go to voice action offered");
    assertEqual((await goVoice.innerText()).trim(), "Go to voice room", "Go to voice label");
    await shot(pageB, "card-voice-activity");
    await closeCardIfOpen(pageB);

    // Voice room tiles: avatar + name buttons open the profile card.
    await openVoiceRoom(pageB, "en");
    const tile = pageB.locator(`.voice-member-tile[data-user-id="${ids.alice}"]`);
    await tile.waitFor({ timeout: 8000 });
    await tile.locator(".voice-member-avatar-btn").click();
    const hostTile = await waitCard(pageB, "alice");
    assertEqual((await hostTile.locator('[data-testid="profile-card-activity"]').innerText()).trim(), "In voice: lounge", "voice tile card shows activity");
    assertEqual(await hostTile.locator(".profile-card-actions button", { hasText: "Message" }).count(), 1, "voice tile card offers Message");
    assertEqual(await hostTile.locator(".profile-card-actions button", { hasText: "Go to voice room" }).count(), 1, "voice tile card offers Go to voice");
    await closeCardIfOpen(pageB);
    await tile.locator(".voice-member-name-btn").click();
    await waitCard(pageB, "alice");
    await pageB.mouse.click(3, 3);
    await pageB.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });

    // Sidebar voice participant row opens the card too.
    const sideVoiceMember = pageB.locator(".sidebar .channel-voice-member").filter({ hasText: "Alice Aria" });
    await sideVoiceMember.first().waitFor({ timeout: 6000 });
    await sideVoiceMember.first().click();
    const hostSide = await waitCard(pageB, "alice");
    assertEqual((await hostSide.locator(".profile-card-display").innerText()).trim(), "Alice Aria", "sidebar voice participant card");
    await closeCardIfOpen(pageB);

    // Bob joins voice too; the voice panel member avatar opens the card.
    await joinVoice(pageB);
    const panelMember = pageB.locator(".voice-panel-member").filter({ hasText: "Alice Aria" });
    await panelMember.first().waitFor({ timeout: 8000 });
    await panelMember.first().locator(".voice-panel-avatar-btn").click();
    const hostPanel = await waitCard(pageB, "alice");
    assertEqual((await hostPanel.locator('[data-testid="profile-card-activity"]').innerText()).trim(), "In voice: lounge", "voice panel card shows activity");
    await closeCardIfOpen(pageB);

    // "Go to voice room" switches from a text channel to the voice channel.
    await selectTextChannel(pageB, "general");
    await memberRow(pageB, ids.alice).locator(".member-name").click();
    const hostGo = await waitCard(pageB, "alice");
    await hostGo.locator(".profile-card-actions button", { hasText: "Go to voice room" }).click();
    await pageB.locator(".voice-room").waitFor({ timeout: 6000 });
    await pageB.locator(".profile-card-host").waitFor({ state: "detached", timeout: 5000 });
    assertEqual((await pageB.locator(".sidebar .channel.active .channel-name").innerText()).trim(), "Lounge", "Go to voice activates the Lounge channel");

    // Bob leaves voice; back to general text.
    await leaveVoice(pageB);
    await selectTextChannel(pageB, "general");

    // Realtime: Alice's card stays open on Bob's screen while Alice leaves voice.
    await memberRow(pageB, ids.alice).locator(".member-avatar-btn").click();
    const hostLive = await waitCard(pageB, "alice");
    await hostLive.locator('[data-testid="profile-card-activity"]').waitFor({ timeout: 6000 });
    await leaveVoice(pageA);
    await waitFor(async () => (await hostLive.locator('[data-testid="profile-card-activity"]').count()) === 0, "card activity disappears when Alice leaves voice", 8000, 100);
    assertEqual(await hostLive.locator(".profile-card-actions button", { hasText: "Go to voice room" }).count(), 0, "Go to voice action disappears after leaving");
    await closeCardIfOpen(pageB);

    return "voice entry points, Go to voice and realtime leave verified";
  });

  // =========================================================== 8. privacy + invisible presence
  await step("Privacy toggles hide bio/status/activity/voice from others, invisible presence hides online, realtime card refresh", async () => {
    // Alice rejoins voice so activity/voice privacy is observable.
    await openVoiceRoom(pageA, "en");
    await joinVoice(pageA);

    await openEditorFromDock(pageA);
    for (const key of ["bio", "status", "activity", "voice"]) {
      const box = pageA.locator(`#profile-privacy-${key}`);
      assert(await box.isChecked(), `${key} privacy starts checked`);
      await pageA.locator(`label[for="profile-privacy-${key}"]`).click();
      assertEqual(await box.isChecked(), false, `${key} privacy unchecked`);
    }
    await saveEditor(pageA);

    const ownHidden = (await apiJson(BASE, "/api/profile", { token: tokens.alice })).json.profile;
    assertPrivacy(ownHidden.privacy, { bio: false, status: false, activity: false, voice: false }, "privacy persisted");
    assertEqual(ownHidden.bio, "Line one\nLine two — hello!", "self still sees own bio");
    assertEqual(ownHidden.custom_status, "Building Siow ✨", "self still sees own status");
    const pubHidden = await apiJson(BASE, `/api/users/${ids.alice}/profile`, { token: tokens.bob });
    assertEqual(pubHidden.status, 200, "hidden profile still available");
    assertEqual(pubHidden.json.profile.bio, null, "hidden bio omitted from public profile");
    assertEqual(pubHidden.json.profile.custom_status, null, "hidden status omitted from public profile");
    assertEqual(pubHidden.json.profile.activity, null, "hidden activity omitted from public profile");
    assertEqual(pubHidden.json.profile.voice_room, null, "hidden voice room omitted from public profile");
    assertEqual(pubHidden.json.profile.display_name, "Alice Aria", "public identity fields still visible");
    assert(typeof pubHidden.json.profile.avatar_url === "string" && typeof pubHidden.json.profile.banner_url === "string", "images still public");

    // Bob's open card: no bio/status/activity, still identity/role/joined.
    await memberRow(pageB, ids.alice).locator(".member-name").click();
    const hostB = await waitCard(pageB, "alice");
    assertEqual(await hostB.locator(".profile-card-status").count(), 0, "hidden status not rendered for other viewer");
    assertEqual(await hostB.locator(".profile-card-bio").count(), 0, "hidden bio not rendered for other viewer");
    assertEqual(await hostB.locator('[data-testid="profile-card-activity"]').count(), 0, "hidden voice/activity not rendered for other viewer");
    assertEqual((await hostB.locator(".profile-card-display").innerText()).trim(), "Alice Aria", "display name still visible");
    assertEqual(await hostB.locator(".profile-role-chip").count(), 1, "role chip still visible");
    assert((await hostB.locator('[data-testid="profile-card-joined"]').innerText()).includes("Member since"), "joined date still visible");
    await shot(pageB, "card-private-view");

    // Alice's own card still shows her hidden fields and her voice activity.
    await pageA.locator(".user-dock-avatar-btn").click();
    const hostSelf = await waitCard(pageA, "alice");
    assertEqual((await hostSelf.locator('[data-testid="profile-card-status"]').innerText()).trim(), "Building Siow ✨", "self card shows hidden status");
    assert((await hostSelf.locator('[data-testid="profile-card-bio"]').innerText()).includes("Line two — hello!"), "self card shows hidden bio");
    assertEqual((await hostSelf.locator('[data-testid="profile-card-activity"]').innerText()).trim(), "In voice: lounge", "self card shows own voice activity");
    await closeCardIfOpen(pageA);

    // Keep Bob's card open while Alice re-enables everything: realtime refresh.
    await openEditorFromDock(pageA);
    for (const key of ["bio", "status", "activity", "voice"]) {
      await pageA.locator(`label[for="profile-privacy-${key}"]`).click();
      assertEqual(await pageA.locator(`#profile-privacy-${key}`).isChecked(), true, `${key} privacy re-enabled`);
    }
    await saveEditor(pageA);
    await hostB.locator('[data-testid="profile-card-status"]').waitFor({ timeout: 10000 });
    assertEqual((await hostB.locator('[data-testid="profile-card-status"]').innerText()).trim(), "Building Siow ✨", "open card refreshes status in realtime");
    assert((await hostB.locator('[data-testid="profile-card-bio"]').innerText()).includes("Line two — hello!"), "open card refreshes bio in realtime");
    await hostB.locator('[data-testid="profile-card-activity"]').waitFor({ timeout: 10000 });
    assertEqual((await hostB.locator('[data-testid="profile-card-activity"]').innerText()).trim(), "In voice: lounge", "open card refreshes activity in realtime");

    // Invisible presence: others see Offline, self still sees Invisible.
    await openEditorFromDock(pageA);
    await pageA.locator('[data-presence="invisible"]').click();
    await saveEditor(pageA);
    const ownInvisible = (await apiJson(BASE, "/api/profile", { token: tokens.alice })).json.profile;
    assertEqual(ownInvisible.presence, "invisible", "own presence is invisible");
    const pubInvisible = (await apiJson(BASE, `/api/users/${ids.alice}/profile`, { token: tokens.bob })).json.profile;
    assertEqual(pubInvisible.presence, "offline", "invisible user appears offline to others");
    assertEqual(pubInvisible.online, false, "invisible user appears offline (online=false) to others");
    assert(!JSON.stringify(pubInvisible).includes("invisible"), "public profile never exposes the invisible state");
    await waitFor(
      async () => (await hostB.locator('[data-testid="profile-presence"]').innerText()).trim() === "Offline",
      "Bob's open card updates to Offline for an invisible Alice",
      10000,
      100
    );
    assertEqual(await hostB.locator('[data-testid="profile-presence"] .presence-dot-inline').getAttribute("class"), "presence-dot-inline presence-offline", "offline dot for others");
    await waitFor(async () => (await memberRow(pageB, ids.alice).getAttribute("class")).includes("offline"), "Bob's member list shows Alice offline", 8000, 100);
    const listed = await apiJson(BASE, "/api/users", { token: tokens.bob });
    const listedAlice = listed.json.find((u) => u.id === ids.alice);
    assertEqual(listedAlice.presence, "offline", "user list hides invisible");
    assertEqual(listedAlice.online, false, "user list online=false for invisible");
    await closeCardIfOpen(pageB);

    await pageA.locator(".user-dock-avatar-btn").click();
    const hostSelfInv = await waitCard(pageA, "alice");
    assertEqual((await hostSelfInv.locator('[data-testid="profile-presence"]').innerText()).trim(), "Invisible", "self card shows Invisible");
    assertEqual(await hostSelfInv.locator('[data-testid="profile-presence"] .presence-dot-inline').getAttribute("class"), "presence-dot-inline presence-invisible", "self dot is invisible");
    await shot(pageA, "self-card-invisible-en");
    await closeCardIfOpen(pageA);

    // Back online: Bob sees Online in realtime.
    await openEditorFromDock(pageA);
    await pageA.locator('[data-presence="online"]').click();
    await saveEditor(pageA);
    await memberRow(pageB, ids.alice).locator(".member-name").click();
    const hostOnline = await waitCard(pageB, "alice");
    assertEqual((await hostOnline.locator('[data-testid="profile-presence"]').innerText()).trim(), "Online", "presence returns online");
    assert(!(await memberRow(pageB, ids.alice).getAttribute("class")).includes("offline"), "member row back online");
    await closeCardIfOpen(pageB);

    // Alice leaves voice to keep later steps clean.
    await leaveVoice(pageA);
    return "privacy + invisible presence verified";
  });

  // =========================================================== 9. badges & roles admin
  await step("Badges admin UI: owner creates/edits/assigns/deletes, realtime chips, admin rank/self restrictions, moderator denial & role change", async () => {
    // Open admin modal on the owner page and switch to the Badges tab.
    await pageO.locator(".user-dock-actions button:has(svg.lucide-shield)").click();
    await pageO.locator(".admin-tabs [role=tab]").first().waitFor({ timeout: 8000 });
    const badgesTab = pageO.locator(".admin-tabs [role=tab]", { hasText: /^Badges$/ });
    await badgesTab.waitFor({ timeout: 5000 });
    await badgesTab.click();
    await pageO.locator('[data-testid="badges-admin"]').waitFor({ timeout: 8000 });
    await pageO.locator('[data-testid="badges-empty"]').waitFor({ timeout: 6000 });

    // Empty editor disables save; required-name hint visible.
    await pageO.locator('[data-testid="badge-add"]').click();
    await pageO.locator('[data-testid="badge-editor"]').waitFor({ timeout: 4000 });
    assertEqual(await pageO.locator('[data-testid="badge-save"]').isDisabled(), true, "empty badge name blocks save");
    assert((await pageO.locator('[data-testid="badge-editor"]').innerText()).includes("Enter a badge name."), "required badge name hint");
    await pageO.locator('[data-testid="badge-editor"] .admin-editor-head button').click();
    await pageO.locator('[data-testid="badge-editor"]').waitFor({ state: "detached", timeout: 4000 });

    // Create "Founder".
    await pageO.locator('[data-testid="badge-add"]').click();
    await pageO.locator('[data-testid="badge-name-input"]').fill("Founder");
    await pageO.locator('[data-testid="badge-desc-input"]').fill("Original crew");
    await pageO.locator('[data-testid="badge-editor"] .badge-swatches button[title="#f1c40f"]').click();
    await pageO.locator('[data-testid="badge-editor"] [data-icon="crown"]').click();
    await pageO.locator('[data-testid="badge-save"]').click();
    await badgeRow(pageO, "Founder").waitFor({ timeout: 8000 });
    assert((await badgeRow(pageO, "Founder").locator('[data-testid="badge-assignees"]').innerText()).includes("Not assigned to anyone yet"), "new badge has no assignees");
    assert((await badgeRow(pageO, "Founder").innerText()).includes("Original crew"), "badge description listed");

    // Duplicate name conflict surfaces a localized error.
    await pageO.locator('[data-testid="badge-add"]').click();
    await pageO.locator('[data-testid="badge-name-input"]').fill("founder");
    await pageO.locator('[data-testid="badge-save"]').click();
    await pageO.locator('[data-testid="badge-form-error"]').waitFor({ timeout: 6000 });
    assertEqual((await pageO.locator('[data-testid="badge-form-error"]').innerText()).trim(), "A badge with this name already exists.", "duplicate badge error");
    await pageO.locator('[data-testid="badge-editor"] .admin-editor-actions button.btn-secondary').click();
    await pageO.locator('[data-testid="badge-editor"]').waitFor({ state: "detached", timeout: 4000 });

    // Create "Helper" and assign it to Alice.
    await pageO.locator('[data-testid="badge-add"]').click();
    await pageO.locator('[data-testid="badge-name-input"]').fill("Helper");
    await pageO.locator('[data-testid="badge-desc-input"]').fill("Always around");
    await pageO.locator('[data-testid="badge-editor"] .badge-swatches button[title="#2ecc71"]').click();
    await pageO.locator('[data-testid="badge-editor"] [data-icon="wrench"]').click();
    await pageO.locator('[data-testid="badge-save"]').click();
    const helperRow = badgeRow(pageO, "Helper");
    await helperRow.waitFor({ timeout: 8000 });
    const helperBadgeId = await helperRow.getAttribute("data-badge-row");
    assert(typeof helperBadgeId === "string" && helperBadgeId.length > 0, "badge row exposes its id");

    // Open Bob's card for Alice so we can assert live badge updates.
    await memberRow(pageB, ids.alice).locator(".member-name").click();
    const hostB = await waitCard(pageB, "alice");
    assertEqual(await hostB.locator(".profile-badge-chip").count(), 0, "Alice has no badges before assignment");

    await helperRow.locator('[data-testid="badge-manage-members"]').click();
    const panel = helperRow.locator('[data-testid="badge-members-panel"]');
    await panel.waitFor({ timeout: 5000 });
    const aliceToggle = panel.locator(`button[data-member-id="${ids.alice}"]`);
    await aliceToggle.waitFor({ timeout: 5000 });
    assert((await aliceToggle.innerText()).includes("Alice Aria"), "assignment panel lists members");
    await aliceToggle.click();
    await waitFor(async () => (await aliceToggle.getAttribute("data-assigned")) === "true", "Alice assigned Helper", 8000, 80);
    assert((await helperRow.locator('[data-testid="badge-assignees"]').innerText()).includes("Alice Aria"), "assignee chip shown on badge row");

    // Realtime chip on Bob's OPEN card and on Alice's own card.
    await waitFor(async () => (await hostB.locator(".profile-badge-chip").allInnerTexts()).some((t) => t.includes("Helper")), "Bob's open card shows the new badge in realtime", 10000, 100);
    await waitFor(
      async () => (await hostB.locator(".profile-badge-chip").filter({ hasText: "Helper" }).count()) === 1,
      "exactly one Helper chip on Alice's card",
      4000,
      60
    );
    assertEqual(await hostB.locator(".profile-badge-chip").filter({ hasText: "Helper" }).getAttribute("data-badge-id"), helperBadgeId, "chip references the badge id");
    await shot(pageB, "card-with-badge-en");
    await closeCardIfOpen(pageB);
    await pageA.locator(".user-dock-avatar-btn").click();
    const hostSelfA = await waitCard(pageA, "alice");
    await waitFor(async () => (await hostSelfA.locator(".profile-badge-chip").allInnerTexts()).some((t) => t.includes("Helper")), "self card shows badge", 8000, 80);
    await closeCardIfOpen(pageA);
    await helperRow.locator('[data-testid="badge-manage-members"]').click();
    await panel.waitFor({ state: "detached", timeout: 4000 });

    // Edit "Helper" -> "Super Helper" with new icon/colour; card updates live.
    await memberRow(pageB, ids.alice).locator(".member-name").click();
    const hostB2 = await waitCard(pageB, "alice");
    await hostB2.locator(".profile-badge-chip").filter({ hasText: "Helper" }).waitFor({ timeout: 6000 });
    await helperRow.locator('[data-testid="badge-edit"]').click();
    await pageO.locator('[data-testid="badge-editor"]').waitFor({ timeout: 4000 });
    assertEqual(await pageO.locator('[data-testid="badge-name-input"]').inputValue(), "Helper", "edit form prefilled");
    assertEqual(await pageO.locator('[data-testid="badge-desc-input"]').inputValue(), "Always around", "edit description prefilled");
    await pageO.locator('[data-testid="badge-name-input"]').fill("Super Helper");
    await pageO.locator('[data-testid="badge-editor"] .badge-swatches button[title="#9b59b6"]').click();
    await pageO.locator('[data-testid="badge-editor"] [data-icon="heart"]').click();
    await pageO.locator('[data-testid="badge-save"]').click();
    const superRow = badgeRow(pageO, "Super Helper");
    await superRow.waitFor({ timeout: 8000 });
    assertEqual(await badgeRow(pageO, "Helper").count(), 0, "old badge name no longer listed");
    await waitFor(async () => (await hostB2.locator(".profile-badge-chip").allInnerTexts()).some((t) => t.includes("Super Helper")), "open card updates badge name in realtime", 10000, 100);
    const superChip = hostB2.locator(".profile-badge-chip").filter({ hasText: "Super Helper" });
    assertEqual(await superChip.evaluate((el) => getComputedStyle(el).color), "rgb(155, 89, 182)", "badge chip uses the new colour");
    assertEqual(await superChip.getAttribute("title"), "Always around", "badge chip tooltip carries description");

    // Unassign -> chip disappears; reassign -> chip returns (live on Bob's open card).
    await superRow.locator('[data-testid="badge-manage-members"]').click();
    const panel2 = superRow.locator('[data-testid="badge-members-panel"]');
    await panel2.waitFor({ timeout: 5000 });
    const aliceToggle2 = panel2.locator(`button[data-member-id="${ids.alice}"]`);
    await aliceToggle2.click();
    await waitFor(async () => (await aliceToggle2.getAttribute("data-assigned")) === "false", "Alice unassigned", 8000, 80);
    await waitFor(async () => (await hostB2.locator(".profile-badge-chip").count()) === 0, "chip disappears in realtime after unassign", 10000, 100);
    await aliceToggle2.click();
    await waitFor(async () => (await aliceToggle2.getAttribute("data-assigned")) === "true", "Alice reassigned", 8000, 80);
    await waitFor(async () => (await hostB2.locator(".profile-badge-chip").filter({ hasText: "Super Helper" }).count()) === 1, "chip returns in realtime after reassign", 10000, 100);
    await superRow.locator('[data-testid="badge-manage-members"]').click();
    await panel2.waitFor({ state: "detached", timeout: 4000 });

    // Delete the unassigned "Founder" badge with confirmation.
    const founderRow = badgeRow(pageO, "Founder");
    await founderRow.locator('[data-testid="badge-delete"]').click();
    await founderRow.locator('[data-testid="badge-delete-confirm"]').waitFor({ timeout: 4000 });
    assert((await founderRow.locator('[data-testid="badge-delete-confirm"]').innerText()).includes("Delete badge “Founder”?"), "delete confirmation names the badge");
    await founderRow.locator('[data-testid="badge-delete-confirm-btn"]').click();
    await waitFor(async () => (await badgeRow(pageO, "Founder").count()) === 0, "Founder badge deleted", 8000, 80);
    await shot(pageO, "badges-admin-owner");

    // Owner assigns a badge to themselves via UI (allowed) and removes it again.
    await superRow.locator('[data-testid="badge-manage-members"]').click();
    const panelOwner = superRow.locator('[data-testid="badge-members-panel"]');
    await panelOwner.waitFor({ timeout: 5000 });
    const ownerToggle = panelOwner.locator(`button[data-member-id="${ids.owner}"]`);
    assertEqual(await ownerToggle.isDisabled(), false, "owner may manage own badges");
    await ownerToggle.click();
    await waitFor(async () => (await ownerToggle.getAttribute("data-assigned")) === "true", "owner assigned own badge", 8000, 80);
    await memberRow(pageB, ids.owner).locator(".member-name").click();
    const hostOwnerB = await waitCard(pageB, "owner");
    await waitFor(async () => (await hostOwnerB.locator(".profile-badge-chip").allInnerTexts()).some((t) => t.includes("Super Helper")), "owner card shows own badge", 10000, 100);
    assertEqual(await hostOwnerB.locator(".profile-role-chip").getAttribute("data-role"), "owner", "owner role chip");
    assertEqual((await hostOwnerB.locator(".profile-role-chip").innerText()).trim(), "Owner", "owner localized role chip");
    await closeCardIfOpen(pageB);
    await ownerToggle.click();
    await waitFor(async () => (await ownerToggle.getAttribute("data-assigned")) === "false", "owner unassigned own badge", 8000, 80);
    await superRow.locator('[data-testid="badge-manage-members"]').click();
    await panelOwner.waitFor({ state: "detached", timeout: 4000 });

    // Library snapshot via API.
    const library = await apiJson(BASE, "/api/badges", { token: tokens.owner });
    assertEqual(library.status, 200, "badge library readable");
    assertEqual(library.json.badges.length, 1, "one badge remains");
    assertEqual(library.json.badges[0].name, "Super Helper", "library name");
    assertEqual(JSON.stringify(library.json.badges[0].assignees), JSON.stringify([ids.alice]), "library assignees");
    assertEqual(library.json.badges[0].icon, "heart", "library icon updated");
    assertEqual(library.json.badges[0].color, "#9b59b6", "library color updated");
    assert(!library.text.includes("created_by"), "library exposes no internal fields");

    // Administrator (Dave) restrictions in the UI: self and owner disabled, lower-ranked members allowed.
    await pageD.locator(".user-dock-actions button:has(svg.lucide-shield)").click();
    await pageD.locator(".admin-tabs [role=tab]").first().waitFor({ timeout: 8000 });
    const daveBadgesTab = pageD.locator(".admin-tabs [role=tab]", { hasText: /^Badges$/ });
    await daveBadgesTab.waitFor({ timeout: 5000 });
    await daveBadgesTab.click();
    await pageD.locator('[data-testid="badges-admin"]').waitFor({ timeout: 8000 });
    const superRowD = badgeRow(pageD, "Super Helper");
    await superRowD.waitFor({ timeout: 8000 });
    await superRowD.locator('[data-testid="badge-manage-members"]').click();
    const panelD = superRowD.locator('[data-testid="badge-members-panel"]');
    await panelD.waitFor({ timeout: 5000 });
    const daveSelf = panelD.locator(`button[data-member-id="${ids.dave}"]`);
    const daveOwner = panelD.locator(`button[data-member-id="${ids.owner}"]`);
    const daveAlice = panelD.locator(`button[data-member-id="${ids.alice}"]`);
    assertEqual(await daveSelf.isDisabled(), true, "admin cannot edit own badges");
    assertEqual(await daveSelf.getAttribute("title"), "You cannot change your own badges.", "self restriction title");
    assertEqual(await daveOwner.isDisabled(), true, "admin cannot manage owner's badges");
    assertEqual(await daveOwner.getAttribute("title"), "Only the owner can manage the owner’s badges.", "owner restriction title");
    assertEqual(await daveAlice.isDisabled(), false, "admin can manage lower-ranked member");
    await shot(pageD, "badges-admin-dave");
    await daveAlice.click();
    await waitFor(async () => (await daveAlice.getAttribute("data-assigned")) === "false", "admin unassigns badge from member", 8000, 80);
    await daveAlice.click();
    await waitFor(async () => (await daveAlice.getAttribute("data-assigned")) === "true", "admin reassigns badge to member", 8000, 80);
    // Dave's API self-grant is rejected even with a real badge id.
    assertEqual((await apiJson(BASE, `/api/users/${ids.dave}/badges/${helperBadgeId}`, { method: "PUT", token: tokens.dave })).status, 403, "admin self-grant rejected by API");
    assertEqual((await apiJson(BASE, `/api/users/${ids.owner}/badges/${helperBadgeId}`, { method: "PUT", token: tokens.dave })).status, 403, "admin owner-grant rejected by API");
    await pageD.keyboard.press("Escape");
    await pageD.locator(".modal").waitFor({ state: "detached", timeout: 6000 });

    // Role change: promote Bob to Moderator while Alice watches his open card.
    await memberRow(pageA, ids.bob).locator(".member-name").click();
    const hostBobA = await waitCard(pageA, "bob");
    assertEqual((await hostBobA.locator(".profile-role-chip").innerText()).trim(), "Member", "Bob starts as Member");
    const roleChange = await apiJson(BASE, `/api/users/${ids.bob}/role`, {
      method: "PATCH",
      token: tokens.owner,
      body: { role_id: "moderator" },
    });
    assertEqual(roleChange.status, 200, `promote Bob: ${roleChange.text}`);
    assertEqual(roleChange.json.role_name, "Moderator", "Bob is Moderator");
    await waitFor(async () => (await hostBobA.locator(".profile-role-chip").getAttribute("data-role")) === "moderator", "open card updates role in realtime", 10000, 100);
    assertEqual((await hostBobA.locator(".profile-role-chip").innerText()).trim(), "Moderator", "open card shows Moderator");
    assertEqual(await hostBobA.locator(".profile-role-chip").evaluate((el) => getComputedStyle(el).color), "rgb(52, 152, 219)", "role chip uses role colour");
    await closeCardIfOpen(pageA);
    await waitFor(async () => (await memberRow(pageB, ids.bob).locator(".member-role-tag").count()) === 1, "Bob's member row gains a role tag", 8000, 80);
    assertEqual((await memberRow(pageB, ids.bob).locator(".member-role-tag").innerText()).trim(), "Moderator", "role tag text");
    const bobPub = await apiJson(BASE, `/api/users/${ids.bob}/profile`, { token: tokens.alice });
    assertEqual(bobPub.json.profile.role, "moderator", "public role reflects moderator");
    assertEqual(bobPub.json.profile.rank, 60, "moderator rank 60");
    assertEqual(bobPub.json.profile.role_color, "#3498db", "moderator role colour");
    // Moderators lack manage_roles: no Badges tab and API denial.
    await pageB.locator(".user-dock-actions button:has(svg.lucide-shield)").click();
    await pageB.locator(".admin-tabs [role=tab]").first().waitFor({ timeout: 8000 });
    const bobTabs = await pageB.locator(".admin-tabs [role=tab]").allInnerTexts();
    assert(!bobTabs.some((t) => t.trim() === "Badges"), `moderator must not see Badges tab: ${JSON.stringify(bobTabs)}`);
    assert(bobTabs.some((t) => t.trim() === "Members"), "moderator still sees Members tab");
    await pageB.keyboard.press("Escape");
    await pageB.locator(".modal").waitFor({ state: "detached", timeout: 6000 });
    assertEqual(
      (await apiJson(BASE, "/api/badges", { method: "POST", token: tokens.bob, body: { name: "ModBadge", icon: "shield", color: "#3498db" } })).status,
      403,
      "moderator cannot create badges via API"
    );

    await pageO.keyboard.press("Escape");
    await pageO.locator(".modal").waitFor({ state: "detached", timeout: 6000 });
    return "badges admin, restrictions, role change and realtime updates verified";
  });

  // =========================================================== 10. settings account integration
  await step("Settings account tab shows status + badge chips and Edit profile opens the editor", async () => {
    await openSettings(pageA);
    await pageA.locator(".settings-account").waitFor({ timeout: 6000 });
    assertEqual((await pageA.locator(".settings-account-name").innerText()).trim(), "Alice Aria", "account name");
    assertEqual((await pageA.locator(".settings-account-status").innerText()).trim(), "Building Siow ✨", "account status");
    await waitFor(async () => (await pageA.locator(".settings-account-badges .profile-badge-chip").allInnerTexts()).some((t) => t.includes("Super Helper")), "account tab shows badge chips", 6000, 80);
    await pageA.locator('[data-testid="settings-edit-profile"]').click();
    await pageA.locator(".settings-account").waitFor({ state: "detached", timeout: 6000 });
    await pageA.locator('[data-testid="profile-editor"]').waitFor({ timeout: 8000 });
    await pageA.locator("#profile-display-name").waitFor({ timeout: 6000 });
    assertEqual(await pageA.locator("#profile-display-name").inputValue(), "Alice Aria", "editor opens with saved name");
    assertEqual(await pageA.locator("#profile-status").inputValue(), "Building Siow ✨", "editor opens with saved status");
    assertEqual(await pageA.locator("#profile-accent-hex").inputValue(), "#12ab34", "editor opens with saved accent");
    assertEqual(await pageA.locator("#profile-privacy-bio").isChecked(), true, "editor reflects privacy on");
    await pageA.locator('[data-testid="profile-image-avatar"] .profile-image-saved img.avatar-img').waitFor({ timeout: 5000 });
    await pageA.locator('[data-testid="profile-image-banner"] img.profile-banner-thumb').waitFor({ timeout: 5000 });
    await pageA.locator('[data-testid="profile-editor"]').screenshot({ path: path.join(ART, "profile-editor-full-en.png") });
    await closeEditorClean(pageA);
    return "settings integration verified";
  });

  // =========================================================== 11a. reload persistence
  await step("Reload persistence: Alice's profile, images, badge and presence survive a full page reload", async () => {
    await pageA.reload({ waitUntil: "domcontentloaded" });
    await waitAppReady(pageA);
    await waitFor(async () => (await pageA.locator(".user-dock-name-btn").innerText()).trim() === "Alice Aria", "dock shows saved display name after reload", 10000, 100);
    await pageA.locator(".user-dock-avatar-btn").click();
    const host = await waitCard(pageA, "alice");
    assertEqual((await host.locator(".profile-card-display").innerText()).trim(), "Alice Aria", "card display name after reload");
    assertEqual((await host.locator('[data-testid="profile-card-status"]').innerText()).trim(), "Building Siow ✨", "card status after reload");
    assert((await host.locator('[data-testid="profile-card-bio"]').innerText()).includes("Line two — hello!"), "card bio after reload");
    assertEqual((await host.locator('[data-testid="profile-presence"]').innerText()).trim(), "Online", "card presence after reload");
    const avatarSrc = await host.locator(".profile-card-avatar img.avatar-img").getAttribute("src");
    const dimsA = await imageLoaded(pageA, avatarSrc);
    assertEqual(JSON.stringify(dimsA), JSON.stringify({ ok: true, w: 512, h: 512 }), "avatar still served after reload");
    await waitFor(async () => (await host.locator(".profile-badge-chip").allInnerTexts()).some((t) => t.includes("Super Helper")), "card badge after reload", 8000, 80);
    assertEqual(await host.locator(".profile-role-chip").getAttribute("data-role"), "member", "role chip after reload");
    await shot(pageA, "card-after-reload-en");
    await closeCardIfOpen(pageA);

    // The Persian page also reloads cleanly with its persisted data.
    await pageC.reload({ waitUntil: "domcontentloaded" });
    await waitAppReady(pageC);
    await pageC.locator(".user-dock-name-btn").click();
    const hostC = await waitCard(pageC, "carol");
    assertEqual((await hostC.locator(".profile-card-display").innerText()).trim(), "کارول", "FA display name after reload");
    assertEqual((await hostC.locator('[data-testid="profile-presence"]').innerText()).trim(), "مزاحم نشوید", "FA presence after reload");
    await closeCardIfOpen(pageC);
    return "reload persistence verified";
  });

  // =========================================================== 12. console/page error check (before server shutdown)
  await step("No uncaught page errors or console errors during the browser run", async () => {
    const pageErrors = logs.filter((l) => l.includes("PAGEERROR"));
    assertEqual(pageErrors.length, 0, `unexpected page errors: ${pageErrors.join(" | ")}`);
    const consoleErrors = logs.filter((l) => l.includes("console.error"));
    // The duplicate-badge-name step intentionally triggers one 409 Conflict
    // response, which the browser itself logs as a failed resource load.
    const unexpectedConsoleErrors = consoleErrors.filter(
      (l) => !/Failed to load resource: the server responded with a status of 409 \(Conflict\)/.test(l)
    );
    assertEqual(
      unexpectedConsoleErrors.length,
      0,
      `unexpected console errors: ${unexpectedConsoleErrors.slice(0, 5).join(" | ")}`
    );
    return `${logs.length} console/network log lines inspected`;
  });

  // Close browser pages before restarting the server so reconnect noise is not logged.
  for (const p of Object.values(pages)) {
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
  browser = null;

  // =========================================================== 11b. server restart persistence
  await step("Server restart persistence: profiles, role, privacy, badge library and images survive a server restart", async () => {
    await server.stop();
    server = null;
    const port2 = PORT + 200; // different free loopback port on the same database
    restartedBase = `http://127.0.0.1:${port2}`;
    restartedServer = await startHeadlessServer({
      dataDir,
      port: port2,
      ownerUser: null,
      ownerPass: null,
      name: SERVER_NAME,
    });
    server = restartedServer;

    const alice2 = await apiLogin(restartedBase, ALICE.username, ALICE.password);
    assertEqual(alice2.user.display_name, "Alice Aria", "login response has saved display name");
    assertEqual(alice2.user.accent_color, "#12ab34", "login response has saved accent");
    assert(typeof alice2.user.avatar_url === "string" && alice2.user.avatar_url.includes(`/api/profile-images/${ids.alice}/avatar?v=`), "login response has avatar URL");
    const own = await apiJson(restartedBase, "/api/profile", { token: alice2.token });
    assertEqual(own.status, 200, "own profile after restart");
    const p = own.json.profile;
    assertEqual(p.display_name, "Alice Aria", "display name persisted");
    assertEqual(p.custom_status, "Building Siow ✨", "status persisted");
    assertEqual(p.bio, "Line one\nLine two — hello!", "bio persisted");
    assertEqual(p.accent_color, "#12ab34", "accent persisted");
    assertEqual(p.presence, "online", "presence preference persisted");
    assertPrivacy(p.privacy, { bio: true, status: true, activity: true, voice: true }, "privacy persisted");
    assertEqual(p.avatar_url, fixtures.urls.avatarUrl2, "avatar URL persisted");
    assertEqual(p.banner_url, fixtures.urls.bannerUrl2, "banner URL persisted");
    assertEqual(p.badges.length, 1, "badge assignment persisted");
    assertEqual(p.badges[0].name, "Super Helper", "assigned badge name persisted");
    assertEqual(p.badges[0].icon, "heart", "assigned badge icon persisted");
    assertEqual(p.badges[0].color, "#9b59b6", "assigned badge colour persisted");

    const imgAvatar = await apiRaw(p.avatar_url, alice2.token, restartedBase);
    assertEqual(imgAvatar.status, 200, "avatar still served after restart");
    assertEqual(imgAvatar.contentType, "image/jpeg", "avatar content-type after restart");
    const imgBanner = await apiRaw(p.banner_url, alice2.token, restartedBase);
    assertEqual(imgBanner.status, 200, "banner still served after restart");
    assertEqual(imgBanner.contentType, "image/jpeg", "banner content-type after restart");
    assertEqual((await apiRaw(fixtures.urls.avatarUrl1, alice2.token, restartedBase)).status, 404, "replaced avatar stays gone after restart");
    assertEqual((await apiRaw(fixtures.urls.bannerUrl1, alice2.token, restartedBase)).status, 404, "replaced banner stays gone after restart");

    const bob2 = await apiLogin(restartedBase, BOB.username, BOB.password);
    assertEqual(bob2.user.role, "moderator", "Bob's moderator role persisted");
    assertEqual(bob2.user.role_name, "Moderator", "Bob's role name persisted");
    const pub = await apiJson(restartedBase, `/api/users/${ids.alice}/profile`, { token: bob2.token });
    assertEqual(pub.json.profile.display_name, "Alice Aria", "public profile after restart");
    assertEqual(pub.json.profile.badges[0].name, "Super Helper", "public badges after restart");
    assert(!("privacy" in pub.json.profile), "public profile still private-field free");

    const owner2 = await apiLogin(restartedBase, OWNER.username, OWNER.password);
    const library = await apiJson(restartedBase, "/api/badges", { token: owner2.token });
    assertEqual(library.status, 200, "badge library after restart");
    assertEqual(library.json.badges.length, 1, "one badge after restart");
    assertEqual(library.json.badges[0].name, "Super Helper", "badge name after restart");
    assertEqual(JSON.stringify(library.json.badges[0].assignees), JSON.stringify([ids.alice]), "badge assignees after restart");

    const carol2 = await apiLogin(restartedBase, CAROL.username, CAROL.password);
    const carolPub = await apiJson(restartedBase, `/api/users/${ids.carol}/profile`, { token: carol2.token });
    assertEqual(carolPub.json.profile.display_name, "کارول", "Persian display name persisted");
    assertEqual(carolPub.json.profile.custom_status, "در حال ساخت", "Persian status persisted");
    assertEqual(carolPub.json.profile.accent_color, "#9b59b6", "Carol accent persisted");

    await server.stop();
    server = null;
    return "restart persistence verified across all users";
  });

  saveReport(true, null);
  console.log(`\nPROFILE E2E PASSED: ${results.filter((r) => r.ok).length} steps, 0 failed`);
}

main()
  .catch((e) => {
    console.error("\nPROFILE E2E FAILED:", e.stack || e.message || e);
    try {
      saveReport(false, e);
    } catch {
      // ignore
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    for (const p of Object.values(pages)) {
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
    try {
      if (fixturesDir) fs.rmSync(fixturesDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });
