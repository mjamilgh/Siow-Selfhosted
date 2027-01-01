#!/usr/bin/env node
// Focused verification E2E for the five core Siow fixes:
//   1. Host capacity: any positive whole number, validation, live apply, persistence, no hardcoded ceiling,
//      owner-only backend enforcement, lowering below member count never removes members.
//   2. Friends/DM rail entry: top of the server rail above server icons in EN LTR, FA RTL and host mode,
//      unread DM + incoming friend-request badge, active-DM exclusion, read/accept clearing, cap at 99.
//   3. Voice: selecting a voice channel auto-joins immediately (no info panel, no extra Join button),
//      microphone only requested after selecting a voice room, mute/deafen preserved + re-asserted across
//      channel switches, old room cleaned up, no duplicate participants, participant sync, screen share
//      start/stop, clean leave, microphone denied never joins or creates a ghost participant.
//
// Uses the real built Host frontend (dist/) served statically, a real headless Rust server, Chromium with
// fake media devices, and a fake Tauri bridge for the Host Dashboard (capacity UI).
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
const REPORT = path.join(ART, "focused-e2e-report.json");
const CONSOLE_LOG = path.join(ART, "focused-e2e-console.log");
fs.mkdirSync(ART, { recursive: true });

const PORT = 39500 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_NAME = "Siow Focused E2E";
const OWNER = { username: "owner", password: "OwnerPass!123", display: "Server Owner" };
const ALICE = { username: "alice", display: "Alice", password: "AlicePass!123" };
const BOB = { username: "bob", display: "Bob", password: "BobPass!123" };
const CAROL = { username: "carol", display: "Carol", password: "CarolPass!123" };
const DAVE = { username: "dave", display: "Dave", password: "DavePass!123" };
const MIC_DENIED_TEXT =
  "Microphone access was denied or no microphone was found. Check Windows privacy settings and your input device.";
const MEMBER_LIMIT_ERROR = "Member limit must be a positive whole number.";
const MEMBER_LIMIT_SAVED = "Member limit saved and applied.";

const logs = [];
const results = [];
let browser = null;
let server = null;
let web = null;
let dataDir = null;
let pageHost = null;
let pageAlice = null;
let pageAliceFa = null;
let pageBob = null;
let pageCarol = null;
let ownerRaw = null;
let daveRaw = null;
let shotNo = 0;

const ids = {};
const tokens = {};
const logins = {};
let stageChannelId = "";
let dmId = "";
let faDigits = (n) => String(n);

async function shot(page, name) {
  shotNo += 1;
  const file = path.join(ART, `focused-${String(shotNo).padStart(2, "0")}-${name}.png`);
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
    for (const [label, p] of [
      ["Host", pageHost],
      ["Alice", pageAlice],
      ["AliceFA", pageAliceFa],
      ["Bob", pageBob],
      ["Carol", pageCarol],
    ]) {
      if (p && !p.isClosed()) {
        try {
          await p.screenshot({ path: path.join(ART, `focused-FAIL-${label}.png`) });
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

/** Opens a WebSocket with a revoked/invalid token; resolves when the upgrade is rejected (no hello). */
function expectWsRejected(label, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${new URL(BASE).host}/ws?token=${encodeURIComponent(token)}`);
    let gotHello = false;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // ignore
      }
      if (ok) resolve(true);
      else reject(new Error(`${label}: WS unexpectedly completed a hello handshake`));
    };
    const timer = setTimeout(() => finish(false), 6000);
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
        if (msg.type === "hello") gotHello = true;
      } catch {
        // ignore non-JSON frames
      }
    });
    ws.addEventListener("close", () => finish(!gotHello));
    ws.addEventListener("error", () => finish(!gotHello));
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

function voiceSnapshots(raw) {
  return raw.events.filter((e) => e.type === "voice.room" && e.room).map((e) => e.room);
}

function latestVoiceSnapshot(raw) {
  const snaps = voiceSnapshots(raw);
  return snaps.length ? snaps[snaps.length - 1] : null;
}

async function waitVoiceSnapshot(raw, predicate, message, timeout = 10000) {
  return waitFor(() => {
    const snap = latestVoiceSnapshot(raw);
    return snap && predicate(snap) ? snap : null;
  }, message, timeout, 80);
}

function snapshotMember(snap, userId) {
  return (snap?.members ?? []).find((m) => m?.user?.id === userId);
}

async function setNumberInputValue(page, locator, value) {
  await locator.evaluate((el, v) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

function normalizeText(s) {
  return String(s ?? "").replace(/\s+/g, " ").trim();
}

async function makeClientPage(label, login, lang, opts = {}) {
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
      window.__gumCalls = 0;
      const md = navigator.mediaDevices;
      const denied = async () => {
        window.__gumCalls += 1;
        throw new DOMException("Permission denied", "NotAllowedError");
      };
      if (md && typeof md.getUserMedia === "function") {
        const orig = md.getUserMedia.bind(md);
        const patched = async (...args) => {
          window.__gumCalls += 1;
          if (seedData.denyMic) throw new DOMException("Permission denied", "NotAllowedError");
          return orig(...args);
        };
        try {
          md.getUserMedia = patched;
        } catch {
          // fall through to the prototype patch below
        }
        try {
          const proto = window.MediaDevices && window.MediaDevices.prototype;
          if (proto) proto.getUserMedia = patched;
        } catch {
          // ignore
        }
      } else if (seedData.denyMic) {
        Object.defineProperty(navigator, "mediaDevices", {
          value: { getUserMedia: denied },
          configurable: true,
        });
      }
    },
    { settings, base: BASE, denyMic: Boolean(opts.denyMic) }
  );
  const page = await newLoggedPage(ctx, label, logs);
  await page.goto(web.url, { waitUntil: "domcontentloaded" });
  await page.locator(".app-shell").waitFor({ timeout: 25000 });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 15000 });
  await page.locator("textarea.composer-input").waitFor({ timeout: 15000 });
  return page;
}

async function makeHostPage() {
  const dataDirSeed = server.info.data_dir || "C:\\siow-data";
  const filesDirSeed = server.info.files_dir || dataDirSeed + "\\files";
  const dbPathSeed = server.info.db_path || dataDirSeed + "\\siow.db";
  const baseInfo = {
    port: PORT,
    bind_addr: "127.0.0.1",
    tls: false,
    server_name: SERVER_NAME,
    local_url: BASE,
    lan_urls: server.info.lan_urls ?? [],
    data_dir: dataDirSeed,
    files_dir: filesDirSeed,
    db_path: dbPathSeed,
    max_upload_bytes: server.info.max_upload_bytes ?? 5 * 1024 * 1024,
    max_users: server.info.max_users ?? 5,
    active_invite_code: server.info.active_invite_code ?? null,
    owner: server.info.owner ?? null,
    started_at: server.info.started_at ?? new Date().toISOString(),
    bootstrap_token: null,
  };
  const seedSettings = {
    language: "en",
    hostOnboarded: true,
    autoStart: false,
    audio: { inputId: "", outputId: "" },
    session: {
      baseUrl: BASE,
      token: tokens.owner,
      user: logins.owner.user,
      serverName: SERVER_NAME,
      mode: "host",
    },
    host: {
      serverName: SERVER_NAME,
      bindAddr: "127.0.0.1",
      port: PORT,
      maxUploadMb: 5,
      maxUsers: 5,
      tlsCert: "",
      tlsKey: "",
      maxMusicSessions: 2,
      musicAllowHttpHosts: [],
      configured: true,
      ownerUsername: OWNER.username,
    },
  };
  const seed = {
    base: BASE,
    ownerToken: tokens.owner,
    baseInfo,
    settings: seedSettings,
    appInfo: {
      version: "1.0.0",
      dataDir: dataDirSeed,
      serverDir: dataDirSeed + "\\server",
      settingsPath: dataDirSeed + "\\settings.json",
    },
    filesDir: filesDirSeed,
    dbPath: dbPathSeed,
  };
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "en-US" });
  await ctx.addInitScript((seedData) => {
    const STORAGE_KEY = "siow.fake.host.v1";
    let stored = null;
    try {
      stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
    } catch {
      stored = null;
    }
    const state = stored && stored.settings ? stored : { settings: seedData.settings };
    window.__tauriCalls = [];
    let cbId = 0;
    const callbacks = new Map();
    const record = (cmd, args) => {
      let copy = {};
      try {
        copy = args === undefined ? {} : JSON.parse(JSON.stringify(args));
      } catch {
        copy = { __unserializable: true };
      }
      window.__tauriCalls.push({ cmd, args: copy });
    };
    const authHeaders = (json) => {
      const h = { authorization: `Bearer ${seedData.ownerToken}` };
      if (json) h["content-type"] = "application/json";
      return h;
    };
    const jsonFetch = async (pathname, init = {}) => {
      const res = await fetch(seedData.base + pathname, init);
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      return { res, text, json };
    };
    const desktopState = () => ({
      dnd: false,
      minimize_to_tray: true,
      close_to_tray: true,
      notifications_enabled: true,
      notification_previews: false,
      autostart: false,
    });
    const invoke = async (cmd, args = {}) => {
      record(cmd, args);
      switch (cmd) {
        case "get_app_info":
          return seedData.appInfo;
        case "load_settings":
          return state.settings;
        case "save_settings":
          state.settings = args.settings;
          try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
          } catch {
            // ignore
          }
          return null;
        case "host_status": {
          const { res, json, text } = await jsonFetch("/api/server", { headers: authHeaders(false) });
          if (!res.ok) throw new Error((json && json.error) || text || `server info failed: ${res.status}`);
          const info = {
            ...seedData.baseInfo,
            max_users: json.max_users,
            max_upload_bytes: json.max_upload_bytes,
            server_name: json.name,
          };
          return {
            running: true,
            info,
            stats: { user_count: json.user_count, online_users: 1, voice_members: 0, uptime_secs: 123 },
            uptimeSecs: 123,
          };
        }
        case "host_set_max_users": {
          const { res, json, text } = await jsonFetch("/api/server/member-limit", {
            method: "PATCH",
            headers: authHeaders(true),
            body: JSON.stringify({ max_users: args.maxUsers }),
          });
          if (!res.ok) throw new Error((json && json.error) || text || `member limit update failed: ${res.status}`);
          return {
            ...seedData.baseInfo,
            max_users: json.max_users,
            max_upload_bytes: json.max_upload_bytes,
            server_name: json.name,
          };
        }
        case "host_users": {
          const { res, json, text } = await jsonFetch("/api/users", { headers: authHeaders(false) });
          if (!res.ok) throw new Error((json && json.error) || text || `users failed: ${res.status}`);
          return json;
        }
        case "host_list_invites": {
          const { res, json } = await jsonFetch("/api/invites", { headers: authHeaders(false) });
          return res.ok && Array.isArray(json) ? json : [];
        }
        case "host_diagnostics": {
          const { json } = await jsonFetch("/api/server", { headers: authHeaders(false) });
          const userCount = json && typeof json.user_count === "number" ? json.user_count : 4;
          return {
            running: true,
            port: seedData.baseInfo.port,
            bindAddr: "127.0.0.1",
            tls: false,
            dataDir: seedData.appInfo.dataDir,
            filesDir: seedData.filesDir,
            dbPath: seedData.dbPath,
            localTcpListening: true,
            localHttpHealthy: true,
            stats: { uptime_secs: 123, online_users: 1, user_count: userCount, voice_members: 0 },
          };
        }
        case "host_create_invite": {
          const { res, json, text } = await jsonFetch("/api/invites", {
            method: "POST",
            headers: authHeaders(false),
          });
          if (!res.ok) throw new Error((json && json.error) || text || `invite failed: ${res.status}`);
          return json;
        }
        case "host_revoke_invite": {
          await jsonFetch(`/api/invites/${encodeURIComponent(args.code)}`, {
            method: "DELETE",
            headers: authHeaders(false),
          });
          return true;
        }
        case "host_start":
          throw new Error("unexpected host_start in fake bridge");
        case "host_stop":
          return null;
        case "host_reload_tls":
          return { ok: true, diagnostics: null };
        case "host_add_firewall_rule":
          return "ok";
        case "get_public_ip":
          return null;
        case "open_data_folder":
          return seedData.appInfo.dataDir;
        case "desktop_update_prefs":
        case "desktop_get_state":
          return desktopState();
        case "desktop_set_dnd":
          return Boolean(args.dnd);
        case "desktop_set_autostart":
          return { enabled: Boolean(args.enabled) };
        case "desktop_set_shortcuts":
          return { registered: [], conflicts: [] };
        case "desktop_notify":
          return true;
        case "desktop_show_main":
        case "desktop_hide_main":
        case "desktop_quit":
          return null;
        case "plugin:event|listen":
          return 1;
        case "plugin:event|unlisten":
          return null;
        default:
          return null;
      }
    };
    window.__TAURI_INTERNALS__ = {
      invoke,
      transformCallback: (cb) => {
        const id = ++cbId;
        callbacks.set(id, cb);
        return id;
      },
      unregisterCallback: (id) => {
        callbacks.delete(id);
      },
      metadata: {
        currentWindow: { label: "main" },
        currentWebview: { label: "main", windowLabel: "main" },
      },
      convertFileSrc: (p) => p,
    };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
  }, seed);
  const page = await newLoggedPage(ctx, "Host", logs);
  await page.goto(web.url, { waitUntil: "domcontentloaded" });
  await page.locator(".app-shell").waitFor({ timeout: 25000 });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 15000 });
  await page.locator(".rail-host").waitFor({ timeout: 15000 });
  await page.locator("textarea.composer-input").waitFor({ timeout: 15000 });
  return page;
}

async function openDashboard(page) {
  await page.locator(".rail-host").click();
  await page.locator(".modal .dash").waitFor({ timeout: 10000 });
  await page.locator(".dash-stats .stat-tile").first().waitFor({ timeout: 10000 });
  await page.locator(".member-row").first().waitFor({ timeout: 10000 });
  // The editable config is synced from stored host settings in an effect after
  // the dialog commits; wait for that sync before reading the capacity field.
  await waitFor(
    async () => {
      const field = await capacityInput(page).catch(() => null);
      if (!field) return false;
      return (await field.inputValue().catch(() => "")).trim().length > 0;
    },
    "dashboard capacity field synced with host settings",
    6000,
    60
  );
}

async function closeDashboard(page) {
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached", timeout: 8000 });
}

async function capacityInput(page) {
  const label = page.locator("label.field").filter({ hasText: "Maximum active members (any positive whole number)" });
  assertEqual(await label.count(), 1, "exactly one member-capacity field");
  return label.locator("input");
}

async function capacityStatText(page) {
  return normalizeText(await page.locator(".dash-stats .stat-tile").nth(2).locator(".stat-value").innerText());
}

async function waitCapacityStat(page, expected, message, timeout = 8000) {
  await waitFor(async () => (await capacityStatText(page)) === expected, `${message} (expected "${expected}")`, timeout, 80);
}

async function hostCalls(page) {
  return page.evaluate(() => window.__tauriCalls || []);
}

async function railOrder(page, label, { expectHost = false } = {}) {
  const friends = page.locator('[data-testid="rail-friends-btn"]');
  const serverGroup = page.locator('[data-testid="rail-server-group"]');
  const serverBtn = page.locator('[data-testid="rail-server-btn"]');
  const spacer = page.locator(".rail-spacer");
  assertEqual(await friends.count(), 1, `${label}: exactly one Friends/DM rail entry`);
  assertEqual(await serverGroup.count(), 1, `${label}: exactly one server group`);
  assertEqual(await serverBtn.count(), 1, `${label}: exactly one server navigation button`);
  assertEqual(await page.locator(".rail-group-social").count(), 1, `${label}: exactly one social group`);
  assertEqual(await page.locator(".rail-group-server").count(), 1, `${label}: exactly one server group container`);
  const fBox = await friends.boundingBox();
  const sBox = await serverGroup.boundingBox();
  const spBox = await spacer.boundingBox();
  assert(fBox && sBox && spBox, `${label}: rail controls must be visible`);
  assert(
    fBox.y + fBox.height <= sBox.y + 1,
    `${label}: Friends entry must sit above the server icon/group (friends bottom ${fBox.y + fBox.height}, server top ${sBox.y})`
  );
  assert(
    sBox.y + sBox.height <= spBox.y + 1,
    `${label}: server group must sit above the rail spacer (server bottom ${sBox.y + sBox.height}, spacer top ${spBox.y})`
  );
  const order = await page.evaluate(() => {
    const rail = document.querySelector(".server-rail");
    const kids = Array.from(rail?.children ?? []);
    const idx = (sel) => kids.findIndex((k) => k.matches(sel));
    return {
      social: idx(".rail-group-social"),
      server: idx(".rail-group-server"),
      spacer: idx(".rail-spacer"),
      host: kids.findIndex((k) => k.querySelector(".rail-host")),
    };
  });
  assert(
    order.social >= 0 && order.social < order.server && order.server < order.spacer,
    `${label}: DOM order must be social < server < spacer (${JSON.stringify(order)})`
  );
  const dir = await page.evaluate(() => document.documentElement.dir);
  if (expectHost) {
    const hostBtn = page.locator(".rail-host");
    assertEqual(await hostBtn.count(), 1, `${label}: host dashboard button present`);
    const hBox = await hostBtn.boundingBox();
    assert(hBox, `${label}: host button visible`);
    assert(
      spBox.y + spBox.height <= hBox.y + 1,
      `${label}: host button must sit below the rail spacer (spacer bottom ${spBox.y + spBox.height}, host top ${hBox.y})`
    );
    assert(order.host > order.spacer, `${label}: host button DOM order after spacer (${JSON.stringify(order)})`);
    return { dir, order, host: true };
  }
  assertEqual(await page.locator(".rail-host").count(), 0, `${label}: client mode has no host dashboard button`);
  return { dir, order, host: false };
}

async function selectVoiceChannel(page, displayName) {
  const channel = page.locator(`.sidebar .channel:has(.channel-name:text-is("${displayName}"))`);
  assertEqual(await channel.count(), 1, `exactly one channel named "${displayName}"`);
  await channel.click();
  await page.locator(".voice-room").waitFor({ timeout: 8000 });
}

function channelWrap(page, displayName) {
  return page.locator(`.sidebar .channel-wrap:has(.channel .channel-name:text-is("${displayName}"))`);
}

async function waitVoiceHeader(page, name) {
  await page.waitForFunction(
    (n) => document.querySelector(".voice-room-head h2")?.textContent?.trim() === n,
    name,
    { timeout: 10000 }
  );
}

async function waitTiles(page, expectedIds, message, timeout = 12000) {
  const expected = expectedIds.slice().sort();
  await waitFor(
    async () => {
      const got = await page
        .locator(".voice-member-tile")
        .evaluateAll((els) => els.map((e) => e.getAttribute("data-user-id")).sort());
      return JSON.stringify(got) === JSON.stringify(expected);
    },
    message,
    timeout,
    100
  );
}

async function waitRoomText(page, text, message, timeout = 10000) {
  await waitFor(
    async () => normalizeText(await page.locator(".voice-room").innerText()).includes(text),
    message,
    timeout,
    100
  );
}

async function waitBadge(page, expected, message, timeout = 10000) {
  await waitFor(
    async () => {
      const texts = await page.locator('[data-testid="rail-social-badge"]').allInnerTexts();
      if (expected === null) return texts.length === 0;
      return texts.length === 1 && normalizeText(texts[0]) === String(expected);
    },
    message,
    timeout,
    100
  );
}

async function gumCalls(page) {
  return page.evaluate(() => window.__gumCalls || 0);
}

async function main() {
  dataDir = makeTempDir("siow-focused-e2e-");
  web = await startStaticServer(path.join(ROOT, "dist"));
  server = await startHeadlessServer({
    dataDir,
    port: PORT,
    ownerUser: OWNER.username,
    ownerPass: OWNER.password,
    ownerDisplay: OWNER.display,
    name: SERVER_NAME,
  });

  logins.owner = await apiLogin(BASE, OWNER.username, OWNER.password);
  tokens.owner = logins.owner.token;
  ids.owner = logins.owner.user.id;

  logins.alice = await register(server.info.active_invite_code, ALICE);
  tokens.alice = logins.alice.token;
  ids.alice = logins.alice.user.id;

  const bobInvite = await apiCreateInvite(BASE, tokens.owner);
  logins.bob = await register(bobInvite.code, BOB);
  tokens.bob = logins.bob.token;
  ids.bob = logins.bob.user.id;

  const carolInvite = await apiCreateInvite(BASE, tokens.owner);
  logins.carol = await register(carolInvite.code, CAROL);
  tokens.carol = logins.carol.token;
  ids.carol = logins.carol.user.id;

  const stageRes = await apiJson(BASE, "/api/channels", {
    method: "POST",
    token: tokens.owner,
    body: { name: "stage", kind: "voice" },
  });
  assertEqual(stageRes.status, 200, `create stage voice channel: ${stageRes.text}`);
  stageChannelId = stageRes.json.id;
  assert(stageChannelId && stageChannelId !== "lounge", "stage channel has its own id");
  faDigits = (n) => new Intl.NumberFormat("fa-IR").format(n);

  browser = await launchBrowser({
    headless: process.env.SIOW_HEADED ? false : true,
    extraArgs: ["--auto-select-desktop-capture-source=Entire screen"],
  });

  pageHost = await makeHostPage();

  // =========================================================== A. host capacity
  await step("Host dashboard: default capacity 4/5, free-form positive integer input, invalid values rejected locally with no bridge calls", async () => {
    await openDashboard(pageHost);
    assertEqual(await capacityStatText(pageHost), "4 / 5", "dashboard starts at 4 / 5");
    const input = await capacityInput(pageHost);
    assertEqual(await input.getAttribute("type"), "number", "capacity input is numeric");
    assertEqual(await input.getAttribute("min"), "1", "capacity input min is 1");
    assertEqual(await input.getAttribute("step"), "1", "capacity input step is 1");
    assertEqual(await input.getAttribute("max"), null, "capacity input has no hardcoded max attribute");
    assertEqual(await input.inputValue(), "5", "capacity input starts at persisted limit 5");
    const baseCalls = await hostCalls(pageHost);
    const baseSetCalls = baseCalls.filter((c) => c.cmd === "host_set_max_users").length;
    const baseSaveCalls = baseCalls.filter((c) => c.cmd === "save_settings").length;
    assertEqual(baseSetCalls, 0, "opening dashboard must not invoke host_set_max_users");

    for (const bad of ["0", "", "-1", "2.5", "1e3", "9007199254740993", "abc"]) {
      await setNumberInputValue(pageHost, input, bad);
      await pageHost.locator(".config-actions button").click();
      await pageHost.locator(".form-error").waitFor({ timeout: 4000 });
      const err = normalizeText(await pageHost.locator(".form-error").innerText());
      assert(err.includes(MEMBER_LIMIT_ERROR), `invalid value ${JSON.stringify(bad)} must show "${MEMBER_LIMIT_ERROR}", got: "${err}"`);
      await sleep(160);
      const calls = await hostCalls(pageHost);
      assertEqual(
        calls.filter((c) => c.cmd === "host_set_max_users").length,
        baseSetCalls,
        `invalid value ${JSON.stringify(bad)} must not invoke host_set_max_users`
      );
      assertEqual(
        calls.filter((c) => c.cmd === "save_settings").length,
        baseSaveCalls,
        `invalid value ${JSON.stringify(bad)} must not persist settings`
      );
    }
    await shot(pageHost, "host-invalid-member-limit");
    return "7 invalid values rejected without side effects";
  });

  await step("Host dashboard: valid 50 saves/applies live, updates API + bridge calls, persists across reload", async () => {
    const input = await capacityInput(pageHost);
    await input.fill("50");
    await pageHost.locator(".config-actions button").click();
    await pageHost.locator(".toast .toast-text", { hasText: MEMBER_LIMIT_SAVED }).waitFor({ timeout: 8000 });
    await waitCapacityStat(pageHost, "4 / 50", "dashboard stat updates to 4 / 50");

    const pub = await apiJson(BASE, "/api/server", { token: tokens.owner });
    assertEqual(pub.status, 200, `GET /api/server: ${pub.text}`);
    assertEqual(pub.json.max_users, 50, "/api/server reflects 50");
    assertEqual(pub.json.user_count, 4, "/api/server still reports 4 active members");
    const health = await apiJson(BASE, "/api/health");
    assertEqual(health.status, 200, `GET /api/health: ${health.text}`);
    assertEqual(health.json.max_users, 50, "/api/health reflects 50");
    assertEqual(health.json.users, 4, "/api/health still reports 4 users");

    const calls = await hostCalls(pageHost);
    const setCalls = calls.filter((c) => c.cmd === "host_set_max_users");
    assert(
      setCalls.some((c) => c.args && c.args.maxUsers === 50),
      `host_set_max_users called with maxUsers=50: ${JSON.stringify(setCalls)}`
    );
    const saves = calls.filter((c) => c.cmd === "save_settings");
    const lastSave = saves[saves.length - 1];
    assertEqual(lastSave?.args?.settings?.host?.maxUsers, 50, "save_settings persisted host.maxUsers=50");
    assertEqual(await (await capacityInput(pageHost)).inputValue(), "50", "capacity input shows 50 after save");
    await shot(pageHost, "host-capacity-50");

    await pageHost.reload({ waitUntil: "domcontentloaded" });
    await pageHost.locator(".app-shell").waitFor({ timeout: 25000 });
    await pageHost.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 15000 });
    await pageHost.locator(".rail-host").waitFor({ timeout: 15000 });
    await pageHost.locator("textarea.composer-input").waitFor({ timeout: 15000 });
    await openDashboard(pageHost);
    await waitCapacityStat(pageHost, "4 / 50", "reloaded dashboard still shows 4 / 50");
    assertEqual(await (await capacityInput(pageHost)).inputValue(), "50", "reloaded dashboard input shows 50");
    const afterReload = await apiJson(BASE, "/api/server", { token: tokens.owner });
    assertEqual(afterReload.json.max_users, 50, "server keeps max_users=50 after reload");
    return "saved 50, applied live, reloaded with 4/50 persisted";
  });

  await step("Host dashboard: no hardcoded ceiling — accepts and displays 250,000,000", async () => {
    const input = await capacityInput(pageHost);
    await input.fill("250000000");
    await pageHost.locator(".config-actions button").click();
    await waitCapacityStat(pageHost, "4 / 250,000,000", "dashboard stat formats 250,000,000 with grouping");
    await pageHost.locator(".toast .toast-text", { hasText: MEMBER_LIMIT_SAVED }).waitFor({ timeout: 8000 });
    const pub = await apiJson(BASE, "/api/server", { token: tokens.owner });
    assertEqual(pub.json.max_users, 250000000, "/api/server accepts 250,000,000");
    const health = await apiJson(BASE, "/api/health");
    assertEqual(health.json.max_users, 250000000, "/api/health accepts 250,000,000");
    const calls = await hostCalls(pageHost);
    assert(
      calls.some((c) => c.cmd === "host_set_max_users" && c.args && c.args.maxUsers === 250000000),
      "host_set_max_users called with 250000000"
    );
    await shot(pageHost, "host-capacity-250m");
    return "250,000,000 accepted end-to-end";
  });

  await step("Backend capacity: owner-only, invalid rejected, lowering below count keeps members, full server rejects new joins without consuming invite", async () => {
    const nonOwner = await apiJson(BASE, "/api/server/member-limit", {
      method: "PATCH",
      token: tokens.alice,
      body: { max_users: 10 },
    });
    assertEqual(nonOwner.status, 403, `non-owner PATCH must be 403: ${nonOwner.text}`);
    assert(nonOwner.text.includes("owner only"), `non-owner PATCH error mentions owner only: ${nonOwner.text}`);

    const bad = await apiJson(BASE, "/api/server/member-limit", {
      method: "PATCH",
      token: tokens.owner,
      body: { max_users: 0 },
    });
    assertEqual(bad.status, 400, `max_users=0 must be rejected: ${bad.text}`);

    const lower = await apiJson(BASE, "/api/server/member-limit", {
      method: "PATCH",
      token: tokens.owner,
      body: { max_users: 2 },
    });
    assertEqual(lower.status, 200, `lowering to 2 must succeed: ${lower.text}`);
    assertEqual(lower.json.max_users, 2, "limit lowered to 2");
    assertEqual(lower.json.user_count, 4, "lowering limit reports 4 active members unchanged");

    const usersRes = await apiJson(BASE, "/api/users", { token: tokens.owner });
    assertEqual(usersRes.status, 200, `GET /api/users: ${usersRes.text}`);
    const active = usersRes.json.filter((u) => !u.kicked && !u.banned);
    assertEqual(active.length, 4, "all 4 existing members remain after lowering below count");
    assertEqual(active.map((u) => u.username).sort().join(","), "alice,bob,carol,owner", "existing members are owner+alice+bob+carol");
    const aliceLogin = await apiJson(BASE, "/api/auth/login", {
      method: "POST",
      body: { username: ALICE.username, password: ALICE.password },
    });
    assertEqual(aliceLogin.status, 200, "existing member can still log in while over the lowered limit");

    const daveInvite = await apiCreateInvite(BASE, tokens.owner);
    const fullReg = await apiJson(BASE, "/api/auth/register", {
      method: "POST",
      body: {
        invite_code: daveInvite.code,
        username: DAVE.username,
        display_name: DAVE.display,
        password: DAVE.password,
      },
    });
    assertEqual(fullReg.status, 403, `registration while full must be rejected: ${fullReg.text}`);
    assert(fullReg.text.includes("this server is full"), `full server error text: ${fullReg.text}`);
    const invitesRes = await apiJson(BASE, "/api/invites", { token: tokens.owner });
    const pendingInvite = (invitesRes.json || []).find((i) => i.code === daveInvite.code);
    assert(pendingInvite, "rejected registration must leave the invite active");
    assertEqual(pendingInvite.uses, 0, "rejected registration must not consume the invite");

    const restore = await apiJson(BASE, "/api/server/member-limit", {
      method: "PATCH",
      token: tokens.owner,
      body: { max_users: 5 },
    });
    assertEqual(restore.status, 200, `restore to 5: ${restore.text}`);
    assertEqual(restore.json.max_users, 5, "limit restored to 5");
    assertEqual(restore.json.user_count, 4, "still 4 members before new registration");

    logins.dave = await register(daveInvite.code, DAVE);
    tokens.dave = logins.dave.token;
    ids.dave = logins.dave.user.id;
    const health = await apiJson(BASE, "/api/health");
    assertEqual(health.json.users, 5, "5 users after dave registers with the preserved invite");
    assertEqual(health.json.max_users, 5, "max_users stays 5 after registration");
    await closeDashboard(pageHost);
    return "lowered to 2 without removing members; full server rejected dave; same invite worked after restoring to 5";
  });

  // =========================================================== B. rail entry / badges
  pageAlice = await makeClientPage("Alice", logins.alice, "en");
  pageAliceFa = await makeClientPage("AliceFA", logins.alice, "fa");
  pageBob = await makeClientPage("Bob", logins.bob, "en");

  await step("Rail order: Friends/DM entry at top above server icons in EN LTR, FA RTL and Host mode; no duplicate navigation", async () => {
    assertEqual(await pageAlice.evaluate(() => document.documentElement.lang), "en", "EN page lang");
    assertEqual(await pageAlice.evaluate(() => document.documentElement.dir), "ltr", "EN page dir");
    assertEqual(await pageAliceFa.evaluate(() => document.documentElement.lang), "fa", "FA page lang");
    assertEqual(await pageAliceFa.evaluate(() => document.documentElement.dir), "rtl", "FA page dir");

    const en = await railOrder(pageAlice, "EN LTR");
    assertEqual(en.dir, "ltr", "EN rail order checked in LTR");
    const fa = await railOrder(pageAliceFa, "FA RTL");
    assertEqual(fa.dir, "rtl", "FA rail order checked in RTL");
    const host = await railOrder(pageHost, "Host", { expectHost: true });
    assertEqual(host.dir, "ltr", "Host rail order checked in LTR");
    await shot(pageAlice, "rail-order-en");
    await shot(pageAliceFa, "rail-order-fa");
    await pageHost.close();
    pageHost = null;
    return "friends < server group < spacer < host in DOM and visually (LTR/RTL/Host)";
  });

  await step("Rail social badge: friend request + unread DM counts, Friends indicators, active DM exclusion, read/accept clears, server nav returns", async () => {
    await waitBadge(pageAlice, null, "Alice starts with no social badge");
    await waitBadge(pageAliceFa, null, "FA Alice starts with no social badge");

    // DMs require an accepted friendship: make Bob and Alice friends first so
    // Bob can open a conversation; Carol's later request stays pending and is
    // the incoming request counted by the rail badge.
    const bobReq = await apiJson(BASE, "/api/friends/requests", {
      method: "POST",
      token: tokens.bob,
      body: { username: ALICE.username },
    });
    assertEqual(bobReq.status, 200, `Bob sends friend request: ${bobReq.text}`);
    const alicePending = await apiJson(BASE, "/api/friends", { token: tokens.alice });
    assertEqual(alicePending.status, 200, `Alice GET /api/friends: ${alicePending.text}`);
    const bobReqRow = (alicePending.json.incoming || []).find((r) => r.user.id === ids.bob);
    assert(bobReqRow, "Alice has an incoming request from Bob");
    const bobAccept = await apiJson(BASE, `/api/friends/requests/${bobReqRow.id}/accept`, {
      method: "POST",
      token: tokens.alice,
    });
    assertEqual(bobAccept.status, 200, `Alice accepts Bob's request: ${bobAccept.text}`);

    const req = await apiJson(BASE, "/api/friends/requests", {
      method: "POST",
      token: tokens.carol,
      body: { username: ALICE.username },
    });
    assertEqual(req.status, 200, `Carol sends friend request: ${req.text}`);
    await waitBadge(pageAlice, "1", "incoming friend request shows badge 1");
    await waitBadge(pageAliceFa, faDigits(1), "FA badge shows Persian digit 1 for friend request");

    const dm = await apiJson(BASE, "/api/dms", {
      method: "POST",
      token: tokens.bob,
      body: { user_id: ids.alice },
    });
    assertEqual(dm.status, 200, `Bob opens DM with Alice: ${dm.text}`);
    dmId = dm.json.id;
    assert(dmId, "DM conversation id returned");
    const sent = await apiJson(BASE, `/api/dms/${dmId}/messages`, {
      method: "POST",
      token: tokens.bob,
      body: { content: "hello alice from bob", client_id: "focus-dm-hello-1" },
    });
    assertEqual(sent.status, 200, `Bob sends DM: ${sent.text}`);
    await waitBadge(pageAlice, "2", "unread DM + incoming request show badge 2");
    await waitBadge(pageAliceFa, faDigits(2), "FA badge shows Persian digit 2 for DM + request");

    await pageAlice.locator('[data-testid="rail-friends-btn"]').click();
    await pageAlice.locator('[data-testid="friends-view"]').waitFor({ timeout: 8000 });
    await pageAlice.locator('[data-testid="friends-sidebar"]').waitFor({ timeout: 8000 });
    assertEqual(await pageAlice.locator(".app-shell.app-shell-social").count(), 1, "social layout active in Friends view");
    assertEqual(await pageAlice.locator(".sidebar .channel").count(), 0, "channel sidebar not duplicated in Friends view");
    assertEqual(
      await pageAlice.locator('[data-testid="rail-friends-btn"]').getAttribute("aria-current"),
      "page",
      "Friends rail entry marks current page"
    );
    assertEqual(
      await pageAlice.locator('[data-testid="rail-server-btn"]').getAttribute("aria-current"),
      null,
      "server rail entry not current in Friends view"
    );
    await waitBadge(pageAlice, "2", "rail badge still 2 while browsing Friends (DM unread + request)");
    await waitFor(
      async () => normalizeText(await pageAlice.locator('[data-testid="friends-home-btn"] .unread-badge').innerText()) === "1",
      "Friends nav shows pending request indicator 1",
      6000,
      80
    );
    await waitFor(
      async () => normalizeText(await pageAlice.locator(`[data-testid="dm-unread-${dmId}"]`).innerText()) === "1",
      "Friends sidebar shows DM unread indicator 1",
      6000,
      80
    );
    assert(
      normalizeText(await pageAlice.locator(`[data-testid="dm-item-${dmId}"]`).innerText()).includes("Bob"),
      "Friends sidebar lists the Bob conversation"
    );

    await pageAlice.locator(`[data-testid="dm-item-${dmId}"]`).click();
    await pageAlice.locator('[data-testid="dm-chat-view"]').waitFor({ timeout: 8000 });
    await waitFor(
      async () => normalizeText(await pageAlice.locator('[data-testid="dm-peer-name"]').innerText()) === "Bob",
      "DM view header shows peer Bob",
      6000,
      80
    );
    await pageAlice.locator(".dm-msg", { hasText: "hello alice from bob" }).waitFor({ timeout: 8000 });
    await waitBadge(pageAlice, "1", "active DM unread is excluded from rail badge (only incoming request remains)");
    assertEqual(
      await pageAlice.locator(`[data-testid="dm-unread-${dmId}"]`).count(),
      0,
      "active DM no longer shows its own unread indicator"
    );

    const aliceFriends = await apiJson(BASE, "/api/friends", { token: tokens.alice });
    assertEqual(aliceFriends.status, 200, `Alice GET /api/friends: ${aliceFriends.text}`);
    const incoming = (aliceFriends.json.incoming || []).find((r) => r.user.id === ids.carol);
    assert(incoming, "Alice has an incoming request from Carol");
    const accept = await apiJson(BASE, `/api/friends/requests/${incoming.id}/accept`, {
      method: "POST",
      token: tokens.alice,
    });
    assertEqual(accept.status, 200, `Alice accepts Carol's request: ${accept.text}`);
    await waitBadge(pageAlice, null, "rail badge hides when DM unread and incoming requests are both 0");
    await waitBadge(pageAliceFa, null, "FA rail badge hides when social unread is 0");
    assertEqual(
      await pageAlice.locator('[data-testid="friends-home-btn"] .unread-badge').count(),
      0,
      "pending friend-request indicator clears after accept"
    );
    assertEqual(
      await pageAlice.locator(`[data-testid="dm-unread-${dmId}"]`).count(),
      0,
      "DM unread indicator stays cleared after accept"
    );

    await pageAlice.locator('[data-testid="rail-server-btn"]').click();
    await pageAlice.locator('[data-testid="friends-view"]').waitFor({ state: "detached", timeout: 8000 });
    await pageAlice.locator('[data-testid="friends-sidebar"]').waitFor({ state: "detached", timeout: 8000 });
    await pageAlice.locator(".sidebar .channel.active").waitFor({ timeout: 8000 });
    await pageAlice.locator("textarea.composer-input").waitFor({ timeout: 8000 });
    assertEqual(
      await pageAlice.locator('[data-testid="rail-friends-btn"]').getAttribute("aria-current"),
      null,
      "Friends rail entry no longer current after server nav"
    );
    assert((await pageAlice.locator(".sidebar .channel").count()) >= 3, "server channel sidebar restored without duplicate nav");
    await shot(pageAlice, "rail-badges-cleared");
    return "badge 1 (request) -> 2 (+DM) -> 1 (active DM excluded) -> hidden after read+accept; server nav restored";
  });

  await step("Rail social badge: unread count caps at 99 across multiple DM conversations", async () => {
    assertEqual(await pageAlice.locator('[data-testid="rail-social-badge"]').count(), 0, "starts with no badge before cap test");
    // DMs require friendship: Bob and Carol are already Alice's friends; add
    // owner and Dave so all four senders can open a conversation with Alice.
    for (const [name, token] of [
      ["owner", tokens.owner],
      ["dave", tokens.dave],
    ]) {
      const r = await apiJson(BASE, "/api/friends/requests", {
        method: "POST",
        token,
        body: { username: ALICE.username },
      });
      assertEqual(r.status, 200, `${name} sends friend request to Alice: ${r.text}`);
      const list = await apiJson(BASE, "/api/friends", { token: tokens.alice });
      assertEqual(list.status, 200, `Alice GET /api/friends: ${list.text}`);
      const row = (list.json.incoming || []).find((x) => x.user.username === name);
      assert(row, `Alice has an incoming request from ${name}`);
      const acc = await apiJson(BASE, `/api/friends/requests/${row.id}/accept`, {
        method: "POST",
        token: tokens.alice,
      });
      assertEqual(acc.status, 200, `Alice accepts ${name}'s request: ${acc.text}`);
    }
    const senders = [
      ["owner", tokens.owner, ids.owner],
      ["bob", tokens.bob, ids.bob],
      ["carol", tokens.carol, ids.carol],
      ["dave", tokens.dave, ids.dave],
    ];
    const convIds = {};
    for (const [name, token] of senders) {
      const open = await apiJson(BASE, "/api/dms", {
        method: "POST",
        token,
        body: { user_id: ids.alice },
      });
      assertEqual(open.status, 200, `${name} opens DM with Alice: ${open.text}`);
      convIds[name] = open.json.id;
    }
    const requests = [];
    for (const [name, token] of senders) {
      for (let i = 0; i < 25; i++) {
        requests.push(
          apiJson(BASE, `/api/dms/${convIds[name]}/messages`, {
            method: "POST",
            token,
            body: { content: `cap ${name} ${i}`, client_id: `focus-cap-${name}-${i}` },
          })
        );
      }
    }
    const sent = await Promise.all(requests);
    const failed = sent.filter((r) => r.status !== 200);
    assertEqual(failed.length, 0, `all 100 DM sends succeed: ${failed.slice(0, 3).map((r) => `${r.status} ${r.text}`).join(" | ")}`);
    await waitBadge(pageAlice, "99", "100 unread DMs cap the rail badge at 99", 20000);
    await waitBadge(pageAliceFa, faDigits(99), "FA rail badge also caps at 99", 15000);
    await pageAlice.locator('[data-testid="rail-friends-btn"]').click();
    await pageAlice.locator('[data-testid="friends-view"]').waitFor({ timeout: 8000 });
    await waitFor(
      async () => (await pageAlice.locator(".friends-sidebar .dm-item").count()) >= 4,
      "Friends sidebar lists 4 unread DM conversations",
      8000,
      100
    );
    await waitBadge(pageAlice, "99", "rail badge remains capped at 99 while viewing Friends");
    await pageAlice.locator('[data-testid="rail-server-btn"]').click();
    await pageAlice.locator(".sidebar .channel.active").waitFor({ timeout: 8000 });
    await waitBadge(pageAlice, "99", "rail badge remains 99 in server view");
    await shot(pageAlice, "rail-badge-99");
    return "4 conversations x 25 unread DMs = 100 unread displayed as 99 (EN) and ۹۹ (FA)";
  });

  // =========================================================== C. voice
  ownerRaw = await rawConnect("owner-observer", tokens.owner);
  const stageChannel = (page) => page.locator('.sidebar .channel:has(.channel-name:text-is("stage"))');
  const loungeChannel = (page) => page.locator('.sidebar .channel:has(.channel-name:text-is("Lounge"))');

  await step("Voice: selecting a voice channel auto-joins immediately, microphone requested only after selection, no info panel", async () => {
    assertEqual(await gumCalls(pageAlice), 0, "no microphone request before selecting a voice channel");
    await selectVoiceChannel(pageAlice, "Lounge");
    await pageAlice.locator(`.voice-member-tile[data-user-id="${ids.alice}"]`).waitFor({ timeout: 12000 });
    await pageAlice.locator('[data-testid="voice-bar-leave"]').waitFor({ timeout: 12000 });
    await pageAlice.locator(".voice-panel.is-connected").waitFor({ timeout: 8000 });
    await pageAlice.locator(".voice-head-status.is-connected").waitFor({ timeout: 8000 });
    assert(
      normalizeText(await pageAlice.locator(".voice-head-status").innerText()).includes("Voice connected"),
      "header shows Voice connected"
    );
    assertEqual(await gumCalls(pageAlice), 1, "microphone requested exactly once when joining");
    assertEqual(await pageAlice.locator(".voice-member-tile").count(), 1, "exactly one participant tile (Alice)");
    await waitRoomText(pageAlice, "1 in the room", "room shows 1 in the room");
    assertEqual(
      await pageAlice.locator(".voice-empty, .voice-controls-card, .voice-side, .voice-big-actions").count(),
      0,
      "no old join/info panels rendered"
    );
    const roomText = normalizeText(await pageAlice.locator(".voice-room").innerText());
    assert(!roomText.includes("You are in the voice room"), "no 'You are in the voice room' info text");
    assert(!roomText.includes("You are in this room"), "no 'You are in this room' info text");
    assertEqual(await pageAlice.locator(".voice-stage-empty").count(), 0, "no empty-stage placeholder while joined");
    assertEqual(await pageAlice.locator(".voice-control-bar").count(), 1, "compact control bar shown in room");
    const snap = await waitVoiceSnapshot(
      ownerRaw,
      (s) => {
        const m = snapshotMember(s, ids.alice);
        return s.channel_id === "lounge" && s.members.length === 1 && Boolean(m) && m.muted === false;
      },
      "server voice snapshot seats Alice in Lounge"
    );
    await waitFor(
      async () => normalizeText(await loungeChannel(pageAlice).locator(".voice-count").innerText()) === "1",
      "sidebar Lounge voice count 1",
      6000,
      80
    );
    assertEqual(
      await channelWrap(pageAlice, "Lounge").locator(".channel-voice-members .channel-voice-member").count(),
      1,
      "sidebar shows one avatar under Lounge"
    );
    await shot(pageAlice, "voice-autojoin-alice");
    return `auto-joined Lounge; gum calls=${await gumCalls(pageAlice)}; observer channel=${snap.channel_id} members=${snap.members.length}`;
  });

  await step("Voice: mute and deafen apply locally and propagate to the room snapshot", async () => {
    await pageAlice.locator('[data-testid="voice-bar-mute"]').click();
    await pageAlice.locator('[data-testid="voice-bar-mute"][aria-pressed="true"]').waitFor({ timeout: 6000 });
    assertEqual(
      await pageAlice.locator('[data-testid="voice-bar-mute"]').getAttribute("aria-label"),
      "Unmute microphone",
      "mute button toggles label"
    );
    await waitVoiceSnapshot(
      ownerRaw,
      (s) => {
        const m = snapshotMember(s, ids.alice);
        return s.channel_id === "lounge" && Boolean(m) && m.muted === true && m.deafened === false;
      },
      "observer sees Alice muted"
    );
    await pageAlice.locator('[data-testid="voice-bar-deafen"]').click();
    await pageAlice.locator('[data-testid="voice-bar-deafen"][aria-pressed="true"]').waitFor({ timeout: 6000 });
    assertEqual(
      await pageAlice.locator('[data-testid="voice-bar-deafen"]').getAttribute("aria-label"),
      "Undeafen",
      "deafen button toggles label"
    );
    await waitVoiceSnapshot(
      ownerRaw,
      (s) => {
        const m = snapshotMember(s, ids.alice);
        return s.channel_id === "lounge" && Boolean(m) && m.muted === true && m.deafened === true;
      },
      "observer sees Alice muted + deafened"
    );
    await waitFor(
      async () => {
        const text = normalizeText(await pageAlice.locator(`.voice-member-tile[data-user-id="${ids.alice}"]`).innerText());
        return text.includes("Muted") && text.includes("Deafened");
      },
      "Alice tile shows Muted and Deafened chips",
      6000,
      100
    );
    await shot(pageAlice, "voice-muted-deafened");
    return "muted=true deafened=true propagated to the server snapshot";
  });

  await step("Voice: switching channels while alone leaves the old room cleanly, keeps mute/deafen, re-asserts state, no duplicate tiles", async () => {
    await selectVoiceChannel(pageAlice, "stage");
    await waitVoiceHeader(pageAlice, "stage");
    await waitTiles(pageAlice, [ids.alice], "Alice is the only tile after switching to stage");
    await pageAlice.locator('[data-testid="voice-bar-leave"]').waitFor({ timeout: 10000 });
    await pageAlice.locator(".voice-panel.is-connected").waitFor({ timeout: 8000 });
    await waitRoomText(pageAlice, "1 in the room", "stage view shows 1 in the room");
    assertEqual(await pageAlice.locator(".voice-member-tile").count(), 1, "no duplicate participant tile after switching");
    assertEqual(
      await pageAlice.locator('[data-testid="voice-bar-mute"]').getAttribute("aria-pressed"),
      "true",
      "mute stays pressed after switching"
    );
    assertEqual(
      await pageAlice.locator('[data-testid="voice-bar-deafen"]').getAttribute("aria-pressed"),
      "true",
      "deafen stays pressed after switching"
    );
    assertEqual(
      await pageAlice.locator('[data-testid="voice-bar-mute"]').getAttribute("aria-label"),
      "Unmute microphone",
      "mute label preserved after switching"
    );
    assertEqual(
      await pageAlice.locator('[data-testid="voice-bar-deafen"]').getAttribute("aria-label"),
      "Undeafen",
      "deafen label preserved after switching"
    );

    await waitVoiceSnapshot(
      ownerRaw,
      (s) => {
        const m = snapshotMember(s, ids.alice);
        return s.channel_id === stageChannelId && s.members.length === 1 && Boolean(m) && m.muted === true && m.deafened === true;
      },
      "observer sees Alice alone in stage with mute/deafen re-asserted"
    );
    const snaps = voiceSnapshots(ownerRaw);
    const lastLounge = snaps
      .map((s, i) => (s.channel_id === "lounge" ? i : -1))
      .reduce((a, b) => Math.max(a, b), -1);
    const shape = JSON.stringify(snaps.map((s) => [s.channel_id, s.members.length]));
    const emptyAfterLounge = snaps.findIndex((s, i) => i > lastLounge && s.channel_id === null && s.members.length === 0);
    const firstStage = snaps.findIndex((s, i) => i > emptyAfterLounge && s.channel_id === stageChannelId);
    assert(lastLounge >= 0, `expected a Lounge snapshot before leaving (${shape})`);
    assert(emptyAfterLounge > lastLounge, `expected an empty snapshot between Lounge and stage (${shape})`);
    assert(firstStage > emptyAfterLounge, `expected a stage snapshot after the empty snapshot (${shape})`);
    assert(!snaps.slice(firstStage).some((s) => s.channel_id === "lounge"), `no stale Lounge snapshot after entering stage (${shape})`);

    await waitFor(
      async () => normalizeText(await stageChannel(pageAlice).locator(".voice-count").innerText()) === "1",
      "sidebar stage voice count 1",
      6000,
      80
    );
    assertEqual(
      await channelWrap(pageAlice, "stage").locator(".channel-voice-members .channel-voice-member").count(),
      1,
      "one avatar under stage"
    );
    assertEqual(await loungeChannel(pageAlice).locator(".voice-count").count(), 0, "Lounge no longer shows a voice count");
    assertEqual(
      await channelWrap(pageAlice, "Lounge").locator(".channel-voice-members .channel-voice-member").count(),
      0,
      "Lounge no longer shows voice avatars"
    );
    await shot(pageAlice, "voice-switched-stage");
    return "Lounge -> empty -> stage; Alice appears once with muted+deafened re-asserted";
  });

  await step("Voice: second participant joins the new room, both see each other, WebRTC connects, no duplicates", async () => {
    await selectVoiceChannel(pageBob, "stage");
    await waitVoiceHeader(pageBob, "stage");
    await pageBob.locator('[data-testid="voice-bar-leave"]').waitFor({ timeout: 12000 });
    await pageBob.locator(".voice-panel.is-connected").waitFor({ timeout: 8000 });
    await waitTiles(pageAlice, [ids.alice, ids.bob], "Alice sees both participants in stage");
    await waitTiles(pageBob, [ids.alice, ids.bob], "Bob sees both participants in stage");
    await waitRoomText(pageAlice, "2 in the room", "Alice sees 2 in the room");
    await waitRoomText(pageBob, "2 in the room", "Bob sees 2 in the room");
    const snap = await waitVoiceSnapshot(
      ownerRaw,
      (s) => {
        if (s.channel_id !== stageChannelId || s.members.length !== 2) return false;
        const a = snapshotMember(s, ids.alice);
        const b = snapshotMember(s, ids.bob);
        return Boolean(a) && Boolean(b) && a.muted === true && a.deafened === true && b.muted === false && b.deafened === false;
      },
      "observer sees Alice + Bob once each in stage"
    );
    assertEqual(new Set(snap.members.map((m) => m.user.id)).size, 2, "snapshot has unique participants");
    await waitFor(
      async () => {
        const countA = await pageAlice.locator(`.voice-member-tile[data-user-id="${ids.bob}"] .peer-state.peer-connected`).count();
        const countB = await pageBob.locator(`.voice-member-tile[data-user-id="${ids.alice}"] .peer-state.peer-connected`).count();
        return countA === 1 && countB === 1;
      },
      "Alice and Bob each establish one WebRTC peer connection",
      30000,
      200
    );
    await waitFor(
      async () => normalizeText(await stageChannel(pageAlice).locator(".voice-count").innerText()) === "2",
      "sidebar stage voice count 2",
      6000,
      80
    );
    assertEqual(
      await channelWrap(pageAlice, "stage").locator(".channel-voice-members .channel-voice-member").count(),
      2,
      "two avatars under stage"
    );
    await shot(pageAlice, "voice-two-participants-alice");
    await shot(pageBob, "voice-two-participants-bob");
    return "both clients and server snapshot show exactly Alice + Bob; peer connected on both";
  });

  await step("Voice: screen share starts and stops cleanly, single-sharer lock visible to both participants", async () => {
    await pageAlice.locator('[data-testid="voice-bar-share"]').click();
    await pageAlice.locator(".stream-dock").waitFor({ timeout: 12000 });
    await pageAlice.locator('[data-testid="voice-bar-share"][aria-label="Stop sharing"]').waitFor({ timeout: 8000 });
    await pageBob.locator(".stream-dock").waitFor({ timeout: 12000 });
    assert(
      normalizeText(await pageBob.locator(".stream-dock").innerText()).includes("Alice is sharing their screen"),
      "Bob sees Alice sharing"
    );
    await waitVoiceSnapshot(
      ownerRaw,
      (s) => {
        const m = snapshotMember(s, ids.alice);
        return s.channel_id === stageChannelId && s.sharer_user_id === ids.alice && Boolean(m) && m.sharing === true;
      },
      "observer sees Alice as the sharer"
    );
    await waitFor(
      async () => (await pageBob.locator(`.voice-member-tile[data-user-id="${ids.alice}"] .voice-chip.accent`).count()) === 1,
      "Bob's Alice tile shows Sharing screen chip",
      8000,
      100
    );
    const bobShareBtn = pageBob.locator('[data-testid="voice-bar-share"]');
    assert(await bobShareBtn.isDisabled(), "Bob's share button is disabled while Alice shares");
    assertEqual(
      await bobShareBtn.getAttribute("title"),
      "Someone else is already sharing their screen.",
      "single-sharer tooltip on Bob"
    );

    await pageAlice.locator('[data-testid="voice-bar-share"]').click();
    await pageAlice.locator(".stream-dock").waitFor({ state: "detached", timeout: 10000 });
    await pageBob.locator(".stream-dock").waitFor({ state: "detached", timeout: 10000 });
    await waitVoiceSnapshot(
      ownerRaw,
      (s) => s.channel_id === stageChannelId && s.sharer_user_id === null && snapshotMember(s, ids.alice)?.sharing === false,
      "observer sees sharing stopped"
    );
    await waitFor(async () => !(await bobShareBtn.isDisabled()), "Bob's share button re-enabled after Alice stops", 8000, 100);
    return "Alice shared, Bob saw the stream + disabled share button; stop cleared both";
  });

  await step("Voice: participant leave updates both sides and frees the room; last leave clears panel, controls and snapshot", async () => {
    await pageBob.locator('[data-testid="voice-bar-leave"]').click();
    await pageBob.locator('[data-testid="voice-bar-leave"]').waitFor({ state: "detached", timeout: 8000 });
    await pageBob.locator(".voice-panel").waitFor({ state: "detached", timeout: 8000 });
    await pageBob.locator(".voice-control-bar").waitFor({ state: "detached", timeout: 8000 });
    await waitTiles(pageBob, [ids.alice], "Bob sees Alice still in the room after leaving");
    await waitRoomText(pageBob, "1 in the room", "Bob sees 1 in the room after leaving");
    await waitTiles(pageAlice, [ids.alice], "Alice sees only herself after Bob leaves");
    await waitRoomText(pageAlice, "1 in the room", "Alice sees 1 in the room after Bob leaves");
    await waitVoiceSnapshot(
      ownerRaw,
      (s) => s.channel_id === stageChannelId && s.members.length === 1 && Boolean(snapshotMember(s, ids.alice)) && !snapshotMember(s, ids.bob),
      "observer sees Bob removed from stage"
    );
    await waitFor(
      async () => normalizeText(await stageChannel(pageAlice).locator(".voice-count").innerText()) === "1",
      "sidebar stage voice count back to 1",
      6000,
      80
    );

    await pageAlice.locator('[data-testid="voice-bar-leave"]').click();
    await pageAlice.locator('[data-testid="voice-bar-leave"]').waitFor({ state: "detached", timeout: 8000 });
    await pageAlice.locator(".voice-panel").waitFor({ state: "detached", timeout: 8000 });
    await pageAlice.locator(".voice-control-bar").waitFor({ state: "detached", timeout: 8000 });
    await waitRoomText(pageAlice, "Nobody is in this voice room yet.", "Alice's stage view returns to empty state after leaving");
    assertEqual(await pageAlice.locator(".voice-member-tile").count(), 0, "Alice has no participant tiles after leaving");
    await waitTiles(pageBob, [], "Bob sees the room empty after Alice leaves");
    await waitRoomText(pageBob, "Nobody is in this voice room yet.", "Bob's stage view returns to empty state after Alice leaves");
    const emptySnap = await waitVoiceSnapshot(
      ownerRaw,
      (s) => s.channel_id === null && s.members.length === 0,
      "observer sees the voice room empty"
    );
    await waitFor(
      async () =>
        (await stageChannel(pageAlice).locator(".voice-count").count()) === 0 &&
        (await channelWrap(pageAlice, "stage").locator(".channel-voice-members").count()) === 0,
      "sidebar stage voice count and avatars removed when the room is empty",
      6000,
      80
    );
    await shot(pageAlice, "voice-left-empty");
    return `Bob left -> 1 tile; Alice left -> room empty (${JSON.stringify(emptySnap)})`;
  });

  await step("Voice: microphone denial blocks joining with a clear error and never creates a ghost participant", async () => {
    pageCarol = await makeClientPage("Carol", logins.carol, "en", { denyMic: true });
    assertEqual(await gumCalls(pageCarol), 0, "no microphone request before Carol selects a voice channel");
    await selectVoiceChannel(pageCarol, "Lounge");
    await pageCarol.locator(".voice-stage-error").waitFor({ timeout: 10000 });
    const errText = normalizeText(await pageCarol.locator(".voice-stage-error").innerText());
    assert(errText.includes(MIC_DENIED_TEXT), `mic denial error shown, got: ${errText}`);
    assertEqual(await gumCalls(pageCarol), 1, "Carol's microphone was requested once after selecting the room");
    await waitFor(
      async () =>
        (await pageCarol.locator(".voice-panel").count()) === 0 &&
        (await pageCarol.locator('[data-testid="voice-bar-leave"]').count()) === 0 &&
        (await pageCarol.locator(".voice-control-bar").count()) === 0,
      "Carol is not shown as joined or joining",
      6000,
      100
    );
    assertEqual(await pageCarol.locator(".voice-member-tile").count(), 0, "no participant tile for Carol");
    await waitRoomText(pageCarol, "Nobody is in this voice room yet.", "Carol sees the room as empty");
    assertEqual(await pageCarol.locator(".voice-head-status").count(), 0, "no connected/joining status pill for denied join");
    assertEqual(await loungeChannel(pageCarol).locator(".voice-count").count(), 0, "Lounge sidebar shows no voice count for Carol");
    assertEqual(
      await channelWrap(pageCarol, "Lounge").locator(".channel-voice-members").count(),
      0,
      "Lounge sidebar shows no avatars for Carol"
    );
    assertEqual(await pageCarol.locator(".voice-stage-error button").count(), 1, "retry button offered after mic denial");
    await sleep(700);
    const snaps = voiceSnapshots(ownerRaw);
    assert(
      snaps.every((s) => !(s.members ?? []).some((m) => m?.user?.id === ids.carol)),
      "observer never saw Carol in any voice snapshot"
    );
    const latest = snaps[snaps.length - 1];
    assert(latest && latest.channel_id === null && latest.members.length === 0, `room stays empty: ${JSON.stringify(latest)}`);
    assertEqual(await pageCarol.locator(".voice-panel").count(), 0, "no voice panel after failed join");
    await shot(pageCarol, "voice-mic-denied");
    return "mic denied -> error text, no join, no ghost participant in server snapshots";
  });

  await step("Kick: removes member from voice/presence/member list, closes WebSocket, revokes session, frees one slot, preserves DM history, rejoin needs invite", async () => {
    const oldDaveToken = tokens.dave;
    const healthBefore = await apiJson(BASE, "/api/health");
    assertEqual(healthBefore.json.users, 5, "5 active members before kick");
    assertEqual(healthBefore.json.max_users, 5, "limit is 5 before kick");
    await pageAlice.locator(`.members-sidebar .member-row[data-user-id="${ids.dave}"]`).waitFor({ timeout: 8000 });

    // Dave's live session sits in a voice room when the owner kicks him.
    daveRaw = await rawConnect("dave-raw", oldDaveToken);
    daveRaw.send({ type: "voice.join", channel_id: "lounge" });
    await waitVoiceSnapshot(
      ownerRaw,
      (s) => s.channel_id === "lounge" && s.members.length === 1 && Boolean(snapshotMember(s, ids.dave)),
      "observer sees Dave in Lounge before kick"
    );

    const kick = await apiJson(BASE, `/api/users/${ids.dave}/kick`, {
      method: "POST",
      token: tokens.owner,
      body: { reason: "focused kick test" },
    });
    assertEqual(kick.status, 200, `owner kicks Dave: ${kick.text}`);

    await waitFor(() => daveRaw.ws.readyState === 3, "kicked Dave's WebSocket is closed", 8000, 80);
    await waitVoiceSnapshot(
      ownerRaw,
      (s) => s.channel_id === null && s.members.length === 0,
      "observer sees kicked Dave removed from voice"
    );
    await waitFor(
      () =>
        ownerRaw.events.some(
          (e) =>
            e.type === "presence" &&
            (e.users || []).some((u) => u.id === ids.dave && u.online === false && u.kicked === true)
        ),
      "owner receives presence update with Dave offline + kicked",
      8000,
      80
    );
    await waitFor(
      () =>
        ownerRaw.events.some(
          (e) => e.type === "server.updated" && e.server && e.server.user_count === 4 && e.server.max_users === 5
        ),
      "owner receives server.updated with user_count 4 after kick",
      8000,
      80
    );

    const healthAfter = await apiJson(BASE, "/api/health");
    assertEqual(healthAfter.json.users, 4, "kick frees exactly one membership slot");
    assertEqual(healthAfter.json.max_users, 5, "configured limit stays 5");
    const serverAfter = await apiJson(BASE, "/api/server", { token: tokens.owner });
    assertEqual(serverAfter.json.user_count, 4, "/api/server reports 4 active members after kick");
    const usersAfter = await apiJson(BASE, "/api/users", { token: tokens.owner });
    assertEqual(usersAfter.status, 200, `GET /api/users: ${usersAfter.text}`);
    const activeAfter = usersAfter.json.filter((u) => !u.kicked && !u.banned);
    assertEqual(activeAfter.length, 4, "active member list excludes kicked Dave");
    assert(!activeAfter.some((u) => u.id === ids.dave), "Dave is no longer an active member");
    const daveEntry = usersAfter.json.find((u) => u.id === ids.dave);
    assert(!daveEntry || daveEntry.kicked === true, "Dave's account row is marked kicked, not deleted");
    await waitFor(
      async () => (await pageAlice.locator(`.members-sidebar .member-row[data-user-id="${ids.dave}"]`).count()) === 0,
      "Alice's member list drops kicked Dave live",
      8000,
      100
    );

    // No silent rejoin through the old session, password, or WebSocket.
    const meOld = await apiJson(BASE, "/api/me", { token: oldDaveToken });
    assertEqual(meOld.status, 401, `kicked token rejected by /api/me: ${meOld.text}`);
    const login = await apiJson(BASE, "/api/auth/login", {
      method: "POST",
      body: { username: DAVE.username, password: DAVE.password },
    });
    assertEqual(login.status, 403, `kicked account login refused: ${login.text}`);
    assert(login.text.includes("removed from the server"), `kicked login explains invite-only return: ${login.text}`);
    await expectWsRejected("kicked Dave WS reconnect", oldDaveToken);

    // Global account + private DM history survive the kick.
    const aliceDms = await apiJson(BASE, "/api/dms", { token: tokens.alice });
    assertEqual(aliceDms.status, 200, `Alice GET /api/dms: ${aliceDms.text}`);
    const daveConv = (aliceDms.json || []).find((c) => c.peer && c.peer.id === ids.dave);
    assert(daveConv, "Alice's conversation list still includes the DM with Dave");
    const history = await apiJson(BASE, `/api/dms/${daveConv.id}/messages`, { token: tokens.alice });
    assertEqual(history.status, 200, `Alice reads preserved DM history: ${history.text}`);
    assertEqual(history.json.length, 25, "all 25 DM messages with kicked Dave are preserved");
    assert(
      history.json.every((m) => String(m.content).startsWith("cap dave ")),
      "preserved DM messages belong to Dave's conversation"
    );

    // Re-admission requires a fresh invite; the single freed slot is used by the
    // returning member and restores the same account.
    const rejoinInvite = await apiCreateInvite(BASE, tokens.owner);
    logins.dave = await register(rejoinInvite.code, {
      username: DAVE.username,
      display: DAVE.display,
      password: "DavePass!456",
    });
    assertEqual(logins.dave.user.id, ids.dave, "invite rejoin restores the same account id");
    assertEqual(Boolean(logins.dave.user.kicked), false, "rejoined account is no longer kicked");
    tokens.dave = logins.dave.token;
    const meNew = await apiJson(BASE, "/api/me", { token: tokens.dave });
    assertEqual(meNew.status, 200, `new rejoin session works: ${meNew.text}`);
    const meOldAgain = await apiJson(BASE, "/api/me", { token: oldDaveToken });
    assertEqual(meOldAgain.status, 401, "pre-kick token stays revoked after rejoin");
    const healthFinal = await apiJson(BASE, "/api/health");
    assertEqual(healthFinal.json.users, 5, "back to 5 active members after rejoin");
    assertEqual(healthFinal.json.max_users, 5, "limit stays 5 after rejoin");
    await waitFor(
      () =>
        ownerRaw.events.some(
          (e) => e.type === "server.updated" && e.server && e.server.user_count === 5 && e.server.max_users === 5
        ),
      "owner receives server.updated after rejoin",
      8000,
      80
    );
    await waitFor(
      async () => (await pageAlice.locator(`.members-sidebar .member-row[data-user-id="${ids.dave}"]`).count()) === 1,
      "Alice's member list shows Dave again after invite rejoin",
      8000,
      100
    );
    const convAfter = await apiJson(BASE, `/api/dms/${daveConv.id}/messages`, { token: tokens.alice });
    assertEqual(convAfter.status, 200, "DM history still readable after rejoin");
    assertEqual(convAfter.json.length, 25, "DM history unchanged after rejoin");
    await shot(pageAlice, "kick-rejoin-alice");
    return "kick closed WS, cleared voice/presence/member list, freed exactly 1 slot, kept DM history; invite rejoin restored the same account";
  });

  await step("No uncaught page errors during the focused E2E", async () => {
    const pageErrors = logs.filter((l) => l.includes("PAGEERROR"));
    assertEqual(pageErrors.length, 0, `unexpected page errors: ${pageErrors.join(" | ")}`);
  });

  saveReport(true, null);
  console.log(`\nFOCUSED E2E PASSED: ${results.filter((r) => r.ok).length} steps, 0 failed`);
}

main()
  .catch((e) => {
    console.error("\nFOCUSED E2E FAILED:", e.stack || e.message || e);
    try {
      saveReport(false, e);
    } catch {
      // ignore
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      if (ownerRaw) ownerRaw.close();
    } catch {
      // ignore
    }
    try {
      if (daveRaw) daveRaw.close();
    } catch {
      // ignore
    }
    for (const p of [pageHost, pageAlice, pageAliceFa, pageBob, pageCarol]) {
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
