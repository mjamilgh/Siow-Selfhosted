#!/usr/bin/env node
// Siow Client Edition browser E2E: real client-only frontend build (dist/) from
// `npm run build:client` + real headless Rust server + Chromium.
//
// Covers: first-run onboarding (no baked-in server default), optional build/
// runtime prefill that is never auto-contacted, address validation + HTTPS
// enforcement, persisted user-chosen endpoints, save/restore precedence over
// prefill, change-server flow (clears session/choice), unreachable saved-server
// state with automatic backoff + manual Retry + recovery, auth/register,
// heartbeat ping, saved-session restore, expired-session re-auth, server
// restart reconnect, sign-out endpoint preservation, and static checks for the
// client-only bundle.
//
// Usage:
//   npm run build:client
//   node e2e/client.e2e.mjs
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

const ART = path.join(ROOT, "e2e", "artifacts", "client");
fs.rmSync(ART, { recursive: true, force: true });
fs.mkdirSync(ART, { recursive: true });
const REPORT = path.join(ART, "client-e2e-report.json");

const PORT = 39100 + Math.floor(Math.random() * 200);
const SERVER_NAME = "Client E2E Server";
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = { username: "owner", password: "OwnerPass!123", display: "Server Owner" };
const SARA = { username: "sara", display: "Sara Client", password: "SaraPass!123" };
const ENDPOINT_KEY = "siow.internal.endpoint.v1";
const SETTINGS_KEY = "siow.settings.v1";
const SAVED_REMOTE = "https://saved.example:8787";
const LEGACY_REMOTE_HTTP = "http://legacy.example:8787";
const PREFILL_REMOTE = "https://prefill.example:8787";

const logs = [];
const results = [];
const statsReport = {};
let browser = null;
let server = null;
let web = null;
let context = null;
let page = null;
let shotCounter = 0;
let dataDir = null;

async function shot(name) {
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
    if (page && !page.isClosed()) {
      try {
        await page.screenshot({ path: path.join(ART, "FAIL.png") });
      } catch {
        // ignore
      }
    }
    throw e;
  }
}

// ------------------------------------------------------------------ helpers

function fieldOn(p, label) {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return p
    .locator("label.field", { has: p.locator("span", { hasText: new RegExp(`^${esc}$`) }) })
    .locator("input, select, textarea")
    .first();
}

function field(label) {
  return fieldOn(page, label);
}

async function bodyTextOf(p) {
  return ((await p.locator("body").innerText()) ?? "").replace(/\s+/g, " ");
}

async function bodyText() {
  return bodyTextOf(page);
}

async function settingsFromStorageOn(p) {
  return p.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, SETTINGS_KEY);
}

async function settingsFromStorage() {
  return settingsFromStorageOn(page);
}

/** Main app shell must not print the server address outside Settings. */
async function assertNoEndpointInMain(where) {
  const text = await bodyText();
  for (const needle of ["127.0.0.1", BASE, `:${PORT}`, "http://", "https://", "Server address", "server address"]) {
    assert(!text.includes(needle), `${where}: main UI must not expose "${needle}" (text: ${text.slice(0, 300)})`);
  }
  const inputAudit = await page.evaluate(() =>
    Array.from(document.querySelectorAll("input, textarea")).map((el) => ({
      type: el.getAttribute("type") ?? "",
      placeholder: el.getAttribute("placeholder") ?? "",
      value: el.value ?? "",
      aria: el.getAttribute("aria-label") ?? "",
    }))
  );
  for (const inp of inputAudit) {
    const all = `${inp.type} ${inp.placeholder} ${inp.value} ${inp.aria}`;
    for (const needle of ["127.0.0.1", `:${PORT}`, "http://", "https://", "192.168"]) {
      assert(!all.includes(needle), `${where}: main input must not contain "${needle}" (${JSON.stringify(inp)})`);
    }
  }
}

async function waitOnline(timeout = 30000) {
  await page.locator(".app-shell").waitFor({ timeout });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout });
  await page.locator("textarea.composer-input").waitFor({ timeout });
}

async function waitReadyChip(p, name, timeout = 30000) {
  await p.locator(".client-server-chip").waitFor({ timeout });
  await waitFor(
    async () => {
      const text = ((await p.locator(".client-server-chip").innerText()) ?? "").replace(/\s+/g, " ");
      return text.includes(name);
    },
    `client server chip should show ${name}`,
    timeout,
    150
  );
}

async function waitAuthForm(p, timeout = 15000) {
  await p.locator(".connect-auth-card form.auth-form").waitFor({ timeout });
}

async function waitOnboarding(p, timeout = 15000) {
  await p.locator(".client-onboarding-card").waitFor({ timeout });
}

function parseMs(text) {
  const m = String(text).match(/([0-9\u06F0-\u06F9]+)\s*ms/);
  if (!m) return null;
  const digits = m[1].replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
  return Number(digits);
}

async function waitNumericPing(timeout = 12000) {
  let last = "";
  await waitFor(
    async () => {
      const loc = page.locator(".conn-pill-ping");
      if ((await loc.count()) === 0) return false;
      last = ((await loc.innerText()) ?? "").trim();
      return parseMs(last) !== null;
    },
    "ping pill should show a measured numeric value",
    timeout,
    200
  );
  return last;
}

function expectedQualityClass(ms) {
  if (ms < 100) return "q-good";
  if (ms <= 200) return "q-fair";
  return "q-poor";
}

function registerSocketTracker() {
  const events = [];
  const sockets = [];
  page.on("websocket", (ws) => {
    const entry = { url: ws.url(), openedAt: Date.now(), closed: false, sent: 0, received: 0 };
    sockets.push(entry);
    ws.on("framesent", (ev) => {
      entry.sent += 1;
      const payload = typeof ev === "string" ? ev : ev?.payload?.toString?.("utf8") ?? String(ev);
      let data = null;
      try {
        data = JSON.parse(payload);
      } catch {
        // ignore non-JSON frames
      }
      if (data && data.type === "ping") {
        events.push({ dir: "ping", id: data.id, t: Date.now(), rawKeys: Object.keys(data).sort() });
      }
    });
    ws.on("framereceived", (ev) => {
      entry.received += 1;
      const payload = typeof ev === "string" ? ev : ev?.payload?.toString?.("utf8") ?? String(ev);
      let data = null;
      try {
        data = JSON.parse(payload);
      } catch {
        // ignore non-JSON frames
      }
      if (data && data.type === "pong") {
        events.push({ dir: "pong", id: data.id, t: Date.now() });
      }
    });
    ws.on("close", () => {
      entry.closed = true;
    });
  });
  return {
    events,
    sockets,
    reset() {
      events.length = 0;
    },
    pings() {
      return events.filter((e) => e.dir === "ping");
    },
    pongs() {
      return events.filter((e) => e.dir === "pong");
    },
  };
}

async function assertHeartbeat(tracker, minPings, timeoutMs = 12000) {
  await waitFor(
    () => {
      const ps = tracker.pings();
      if (ps.length < minPings) return false;
      const pos = tracker.pongs();
      return ps.every((p) => pos.some((q) => q.id === p.id));
    },
    `expected >= ${minPings} ping frames with matching pongs`,
    timeoutMs,
    50
  );
  const pings = tracker.pings();
  const pongs = tracker.pongs();
  const ids = pings.map((p) => p.id);
  for (const id of ids) {
    assert(typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id), `heartbeat id should be a safe opaque token, got ${JSON.stringify(id)}`);
    assertEqual(pings.filter((p) => p.id === id).length, 1, `heartbeat id ${id} must be unique`);
    const matching = pongs.filter((p) => p.id === id);
    assertEqual(matching.length, 1, `server must echo pong with id ${id}`);
  }
  for (const pong of pongs) {
    assert(ids.includes(pong.id), `pong id ${pong.id} must match a sent ping`);
  }
  for (let i = 0; i + 1 < pings.length; i++) {
    const pong = pongs.find((p) => p.id === pings[i].id);
    assert(pong, `missing pong for ${pings[i].id}`);
    assert(pong.t <= pings[i + 1].t, `heartbeat ${pings[i].id} overlapped the next ping`);
    const rtt = pong.t - pings[i].t;
    assert(rtt >= 0 && rtt < 5000, `implausible local RTT ${rtt} ms`);
  }
  const gaps = [];
  for (let i = 1; i < pings.length; i++) gaps.push(pings[i].t - pings[i - 1].t);
  for (const gap of gaps) {
    assert(gap >= 1800 && gap <= 5500, `heartbeat interval out of 2-5 s range: ${gap} ms (gaps ${gaps.join(", ")})`);
  }
  return { ids, gaps, pongs: pongs.map((p) => ({ id: p.id, rttMs: 0 })) };
}

async function submitLoginOn(p, username, password) {
  await fieldOn(p, "Username").fill(username);
  await fieldOn(p, "Password").fill(password);
  await p.locator('.connect-auth-card button[type="submit"]').click();
}

// --------------------------------------------------------------------- main

async function main() {
  console.log("Siow Client Edition browser E2E");
  dataDir = makeTempDir("siow-client-e2e-");

  // Static check: this must be the Client Edition bundle, not the host build.
  const assetDir = path.join(ROOT, "dist", "assets");
  assert(fs.existsSync(assetDir), "dist/assets missing — run `npm run build:client` first");
  const jsFiles = fs.readdirSync(assetDir).filter((f) => f.endsWith(".js"));
  const cssFiles = fs.readdirSync(assetDir).filter((f) => f.endsWith(".css"));
  const allJs = jsFiles.map((f) => fs.readFileSync(path.join(assetDir, f), "utf8")).join("\n");
  const allCss = cssFiles.map((f) => fs.readFileSync(path.join(assetDir, f), "utf8")).join("\n");
  assert(allCss.includes(".client-auth-inner"), "dist must be the client build (client auth CSS missing)");
  for (const forbidden of [
    "host_start",
    "host_stop",
    "host_create_invite",
    "host_add_firewall_rule",
    "get_public_ip",
    // Host-edition screens and their host-only strings must not ship in the client bundle.
    "Host dashboard",
    "Create firewall rule",
    "New invite code",
    "Host a server",
    "Set up my server",
    "Connect to a Siow server",
    "Test connection",
    "Join a friend",
    "hostDash.",
    "hostSetup.",
    "welcome.title",
    "connect.test",
  ]) {
    assert(!allJs.includes(forbidden), `client bundle must not contain host command/UI marker "${forbidden}"`);
  }
  assert(allJs.includes("client_endpoint"), "client bundle should wire the internal get_client_endpoint command");
  assert(allJs.includes("log_client_diagnostic"), "client bundle should wire the internal diagnostic logger");
  assert(allJs.includes("siow.internal.endpoint.v1"), "client bundle should support the optional browser prefill key");
  assert(allJs.includes("connect.clientServerLabel"), "client bundle should include the client onboarding strings");
  assert(allJs.includes("connect.clientTitle"), "client bundle should include the client auth strings");

  web = await startStaticServer(path.join(ROOT, "dist"), 0);
  browser = await launchBrowser({ headless: true });
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await newLoggedPage(context, "client", logs);

  const healthCalls = [];
  const remoteRequests = [];
  page.on("request", (req) => {
    const u = req.url();
    if (u.endsWith("/api/health")) healthCalls.push(u);
    if (!u.startsWith(web.url) && !u.startsWith("data:") && !u.startsWith("blob:")) remoteRequests.push(u);
  });
  const tracker = registerSocketTracker();

  // ================================================ 1. first-run onboarding
  await step("fresh launch with no saved server or prefill: empty onboarding in Persian RTL, no network request until the user checks an address", async () => {
    await page.goto(web.url, { waitUntil: "domcontentloaded" });
    await waitOnboarding(page);
    assertEqual(await page.evaluate(() => document.documentElement.lang), "fa", "client default language");
    assertEqual(await page.evaluate(() => document.documentElement.dir), "rtl", "client default direction is RTL");
    assertEqual(await page.locator(".welcome-inner").count(), 0, "client edition must never show the welcome mode cards");
    assertEqual(await page.locator(".client-auth-inner input").count(), 1, "onboarding starts with only the server address input");
    assertEqual(await page.locator('[data-testid="client-server-address"]').inputValue(), "", "address input is empty without saved endpoint/prefill");
    assertEqual(healthCalls.length, 0, "no automatic health probe without a saved server");
    assert((await bodyText()).includes("Server address") || (await bodyText()).length > 0, "onboarding text rendered");
    await shot("onboarding-fa");
    // Switch to English through the in-app language toggle.
    await page.locator(".lang-toggle button", { hasText: "English" }).click();
    await waitFor(
      async () => (await bodyText()).includes("Enter your server address"),
      "English onboarding subtitle",
      5000,
      100
    );
    assertEqual(await page.evaluate(() => document.documentElement.lang), "en", "language switched to English");
    assertEqual(await page.evaluate(() => document.documentElement.dir), "ltr", "layout switched to LTR");
    assert((await bodyText()).includes("Check server"), "check button label");
    assert((await bodyText()).includes("certificate must include that LAN IP or hostname"), "LAN certificate guidance visible");
    assertEqual(healthCalls.length, 0, "switching language must not probe any server");
    await shot("onboarding-en");
    return "empty onboarding rendered; zero automatic network requests";
  });

  // ================================================ 2. validation + address persistence
  await step("address validation rejects empty/malformed/insecure-LAN input without requests; unreachable loopback reports error without persisting; reachable server persists and shows ready auth", async () => {
    const input = page.locator('[data-testid="client-server-address"]');
    // Empty.
    await page.locator('[data-testid="client-check-server"]').click();
    await page.locator(".form-error").waitFor({ timeout: 3000 });
    assert((await page.locator(".form-error").innerText()).includes("Enter your server address"), "empty address error");
    // Malformed.
    await input.fill("not a valid url");
    await page.locator('[data-testid="client-check-server"]').click();
    await waitFor(async () => (await page.locator(".form-error").innerText()).includes("valid server address"), "invalid address error", 3000, 100);
    // Remote/LAN plaintext HTTP is rejected client-side without a network request.
    await input.fill("http://192.168.1.20:8787");
    await page.locator('[data-testid="client-check-server"]').click();
    await waitFor(async () => (await page.locator(".form-error").innerText()).includes("Use https://"), "insecure LAN error", 3000, 100);
    assertEqual(healthCalls.length, 0, "invalid/insecure addresses must not trigger network probes");
    // Loopback plaintext HTTP is allowed for tests; a closed port reports reachability/certificate guidance.
    await input.fill("http://127.0.0.1:1");
    await page.locator('[data-testid="client-check-server"]').click();
    await waitFor(
      async () => {
        const err = await page.locator(".form-error").innerText().catch(() => "");
        return err.includes("Could not reach the server") && err.includes("certificate");
      },
      "unreachable server error with certificate hint",
      8000,
      150
    );
    assertEqual(healthCalls.length, 1, "only the valid loopback address was probed");
    let stored = await settingsFromStorage();
    assert(!stored?.lastClient, "failed check must not persist a server choice");
    assertEqual(await page.locator(".client-onboarding-card").count(), 1, "stays on onboarding after failed check");

    // Start the real server and check its address.
    server = await startHeadlessServer({
      dataDir,
      port: PORT,
      name: SERVER_NAME,
      ownerUser: OWNER.username,
      ownerPass: OWNER.password,
      ownerDisplay: OWNER.display,
    });
    const ownerLogin = await apiLogin(BASE, OWNER.username, OWNER.password);
    const invite = await apiCreateInvite(BASE, ownerLogin.token);
    statsReport.inviteCode = invite.code;

    await input.fill(BASE);
    await page.locator('[data-testid="client-check-server"]').click();
    await waitReadyChip(page, SERVER_NAME, 15000);
    await waitAuthForm(page, 10000);
    const chip = ((await page.locator(".client-server-chip").innerText()) ?? "").replace(/\s+/g, " ");
    assert(chip.includes("Connected to Client E2E Server"), `ready chip text: ${chip}`);
    assert(chip.includes("1/5"), `ready chip member count: ${chip}`);
    assertEqual(((await page.locator('[data-testid="client-active-endpoint"]').innerText()) ?? "").trim(), BASE, "active endpoint displayed on ready auth screen");
    await waitFor(async () => {
      const s = await settingsFromStorage();
      return s?.lastClient?.baseUrl === BASE;
    }, "checked endpoint persisted in settings", 5000, 100);
    stored = await settingsFromStorage();
    assertEqual(stored.lastClient.baseUrl, BASE, "persisted lastClient baseUrl");
    assertEqual(stored.lastClient.serverName, SERVER_NAME, "persisted server name");
    assert(!stored.session, "checking a server alone must not create a session");
    await shot("ready-auth");
    return "client-side validation, loopback-only HTTP, persisted endpoint, ready auth";
  });

  // ================================================ 3. register + heartbeat + settings
  let currentToken = "";

  await step("register via invite as Sara: enters main, heartbeat sends unique ping ids, matched pongs, 2-5 s cadence, live numeric ping; Settings shows address and Change server", async () => {
    tracker.reset();
    await page.getByRole("tab", { name: "Register with invite" }).click();
    await page.locator('input[placeholder="Invitation link or 8-character code"]').fill(statsReport.inviteCode);
    await field("Display name").fill(SARA.display);
    await field("Username").fill(SARA.username);
    await field("Password").fill(SARA.password);
    const submit = page.locator('.connect-auth-card button[type="submit"]');
    assert((await submit.innerText()).includes("Create account & connect"), "register submit label");
    await submit.click();
    await page.locator(".app-shell").waitFor({ timeout: 20000 });
    await waitOnline(20000);
    await shot("main-registered");

    const hb = await assertHeartbeat(tracker, 3, 12000);
    const pingText = await waitNumericPing(10000);
    const pingMs = parseMs(pingText);
    assert(pingMs !== null, `numeric ping text: ${pingText}`);
    const pingClass = (await page.locator(".conn-pill-ping").getAttribute("class")) ?? "";
    const expected = expectedQualityClass(pingMs);
    assert(pingClass.split(/\s+/).includes(expected), `ping color class for ${pingMs} ms should be ${expected}, got "${pingClass}"`);
    assertEqual(((await page.locator(".conn-pill-status").innerText()) ?? "").trim(), "Connected", "connection pill status online");
    const pillTitle = (await page.locator(".conn-pill").getAttribute("title")) ?? "";
    assert(/WebSocket/i.test(pillTitle), `ping tooltip should explain WebSocket RTT: ${pillTitle}`);
    const pillInSidebar = await page.evaluate(() => {
      const pill = document.querySelector(".conn-pill");
      const bottom = document.querySelector(".sidebar-bottom");
      const dock = document.querySelector(".user-dock");
      if (!pill || !bottom || !dock || pill.parentElement !== bottom) return false;
      return Boolean(pill.compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    assert(pillInSidebar, "ping pill should sit in the sidebar bottom right with the voice/user controls");

    const settings = await settingsFromStorage();
    assert(settings?.session?.mode === "client" && settings.session.token, "client session saved after registration");
    assertEqual(settings.session.baseUrl, BASE, "stored session targets the chosen server");
    assertEqual(settings.lastClient.baseUrl, BASE, "stored last server matches");
    currentToken = settings.session.token;
    statsReport.heartbeat = { pings: hb.ids.length, gaps: hb.gaps, uiText: pingText, uiQuality: expected };
    await assertNoEndpointInMain("main view");

    // Settings shows the active address and a clear Change server action.
    await page.locator('button[aria-label="Settings"]').click();
    await page.locator(".modal").waitFor({ timeout: 5000 });
    const modalText = ((await page.locator(".modal").innerText()) ?? "").replace(/\s+/g, " ");
    assert(modalText.includes("Server address"), "client settings shows server address label");
    assert(modalText.includes(BASE), "client settings shows active server address");
    assertEqual(((await page.locator('[data-testid="settings-server-address"]').innerText()) ?? "").trim(), BASE, "settings address value");
    assertEqual(await page.locator('[data-testid="settings-change-server"]').count(), 1, "settings Change server button present");
    await shot("settings-address");
    await page.locator(".modal .modal-head-extra > button.icon-btn:last-child").first().click();
    await page.locator(".modal").waitFor({ state: "detached", timeout: 5000 });
    return `registered; ${hb.ids.length} heartbeats ${hb.gaps.map((g) => `${g}ms`).join("/")}; ping ${pingText} (${expected})`;
  });

  // ================================================ 4. saved-session restore
  await step("relaunch/reload with saved session: auto-connects to the saved endpoint, validates via /api/me, restores main", async () => {
    const meCalls = [];
    const onReq = (req) => {
      if (req.url().endsWith("/api/me")) meCalls.push(Date.now());
    };
    page.on("request", onReq);
    tracker.reset();
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitOnline(25000);
    page.off("request", onReq);
    assert(meCalls.length >= 1, "saved session should be validated via /api/me on auto-restore");
    assertEqual(await page.locator(".client-auth-inner").count(), 0, "auth screen not shown when saved session is valid");
    assert((await page.locator(".user-dock-name").innerText()).trim() === SARA.display, "restored user display name");
    const hb = await assertHeartbeat(tracker, 2, 10000);
    const pingText = await waitNumericPing(10000);
    assert(parseMs(pingText) !== null, `numeric ping after restore: ${pingText}`);
    await assertNoEndpointInMain("restored main");
    await shot("restored-main");
    const settings = await settingsFromStorage();
    assertEqual(settings.session.token, currentToken, "stored token unchanged by restore");
    return `restored main, /api/me calls=${meCalls.length}, ping ${pingText}, heartbeats=${hb.ids.length}`;
  });

  // ================================================ 5. expired session re-auth
  await step("expired saved token: auto-restore gets 401, clears session, shows ready auth for saved endpoint with username; wrong vs correct login", async () => {
    await page.evaluate((key) => {
      const s = JSON.parse(localStorage.getItem(key));
      s.session.token = "expired-invalid-token";
      localStorage.setItem(key, JSON.stringify(s));
    }, SETTINGS_KEY);
    tracker.reset();
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitAuthForm(page, 15000);
    await waitReadyChip(page, SERVER_NAME, 10000);
    const stored = await settingsFromStorage();
    assert(!stored.session, "expired session must be cleared from storage");
    assertEqual(stored.lastClient?.baseUrl, BASE, "saved endpoint preserved after expired session");
    assertEqual(await page.locator('[data-testid="client-active-endpoint"]').innerText(), BASE, "saved endpoint shown on ready auth");
    assertEqual(await field("Username").inputValue(), SARA.username, "saved username prefilled after re-auth");
    assert((await bodyText()).includes("Your session has expired"), "session-expired message shown");
    await shot("reauth-expired");

    await field("Password").fill("WrongPassword!1");
    await page.locator('.connect-auth-card button[type="submit"]').click();
    await page.locator(".form-error").waitFor({ timeout: 8000 });
    const errText = ((await page.locator(".form-error").innerText()) ?? "").trim();
    assert(errText.includes("Incorrect username or password"), `auth failure message: ${errText}`);
    assert((await page.locator(".client-server-chip").count()) === 1, "still on ready auth screen after 401");

    await field("Password").fill(SARA.password);
    await page.locator('.connect-auth-card button[type="submit"]').click();
    await waitOnline(20000);
    await waitNumericPing(10000);
    const settings = await settingsFromStorage();
    assert(settings?.session?.mode === "client" && settings.session.token && settings.session.token !== "expired-invalid-token", "fresh session token stored after re-login");
    currentToken = settings.session.token;
    return "expired token cleared, auth error distinguished, re-login restored main";
  });

  // ================================================ 6. server stop/restart + ping
  await step("server stops: reconnect banner + ping '-- ms'; server restarts: auto-reconnect, ping resumes, messaging works", async () => {
    await server.stop();
    await page.locator(".conn-banner").waitFor({ timeout: 10000 });
    const bannerText = ((await page.locator(".conn-banner").innerText()) ?? "").replace(/\s+/g, " ");
    assert(/Reconnecting|Connection lost/i.test(bannerText), `banner text: ${bannerText}`);
    await waitFor(
      async () => {
        const status = ((await page.locator(".conn-pill-status").innerText()) ?? "").trim();
        const ping = ((await page.locator(".conn-pill-ping").innerText()) ?? "").trim();
        const cls = (await page.locator(".conn-pill-ping").getAttribute("class")) ?? "";
        return /Reconnecting|Connection lost/i.test(status) && ping === "-- ms" && !/q-good|q-fair|q-poor/.test(cls);
      },
      "offline ping pill should show -- ms without quality color",
      8000,
      150
    );
    await shot("offline-reconnecting");
    await waitFor(
      async () => {
        const text = ((await page.locator(".conn-banner").innerText()) ?? "").replace(/\s+/g, " ");
        const m = text.match(/Attempt\s+(\d+)/);
        return m && Number(m[1]) >= 2;
      },
      "banner should show automatic reconnect attempt >= 2",
      12000,
      150
    );
    assertEqual(await page.locator(".app-shell").count(), 1, "app shell stays mounted while server is down");
    assertEqual(await page.locator(".client-auth-inner").count(), 0, "network outage must not show the auth screen");
    await assertNoEndpointInMain("offline main view");

    tracker.reset();
    server = await startHeadlessServer({
      dataDir,
      port: PORT,
      name: SERVER_NAME,
      ownerUser: null,
      ownerPass: null,
      maxUploadMb: 5,
    });
    await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout: 30000 });
    await waitFor(
      async () => ((await page.locator(".conn-pill-status").innerText()) ?? "").trim() === "Connected",
      "pill back to Connected after restart",
      10000,
      150
    );
    const pingText = await waitNumericPing(10000);
    const pingMs = parseMs(pingText);
    assert(pingMs !== null, `numeric ping after reconnect: ${pingText}`);
    const pingCls = (await page.locator(".conn-pill-ping").getAttribute("class")) ?? "";
    assert(pingCls.split(/\s+/).includes(expectedQualityClass(pingMs)), `ping quality color after reconnect: "${pingCls}" for ${pingMs} ms`);
    const hb = await assertHeartbeat(tracker, 2, 10000);

    const marker = "client e2e message after reconnect";
    const ta = page.locator("textarea.composer-input");
    await ta.fill(marker);
    await ta.press("Enter");
    await waitFor(
      async () => {
        const loc = page.locator(".messages-inner .msg", { has: page.locator(".msg-text", { hasText: marker }) }).first();
        if ((await loc.count()) === 0) return false;
        const cls = (await loc.getAttribute("class")) ?? "";
        return !cls.includes("msg-pending") && !cls.includes("msg-failed");
      },
      "message committed after auto-reconnect",
      12000,
      200
    );
    const refreshed = await apiLogin(BASE, SARA.username, SARA.password);
    const channels = (await apiJson(BASE, "/api/channels", { token: refreshed.token })).json;
    const general = channels.find((c) => c.name === "general") ?? channels.find((c) => c.kind === "text");
    const msgs = (await apiJson(BASE, `/api/channels/${encodeURIComponent(general.id)}/messages?limit=50`, { token: refreshed.token })).json;
    assert(msgs.some((m) => m.content === marker), "message stored server-side after reconnect");
    currentToken = refreshed.token;
    await shot("after-restart");
    return `offline pill '-- ms'; reconnected; ping ${pingText}; ${hb.ids.length} new heartbeats; message delivered`;
  });

  // ================================================ 7. sign out + change server
  await step("sign out keeps the saved server and shows ready auth; Change server clears the saved choice and prefills the previous address; checking again persists it", async () => {
    await page.locator('.user-dock-actions button[aria-label="Sign out"]').click();
    await page.locator(".signout-pop").waitFor({ timeout: 5000 });
    await page.locator(".signout-pop .btn-danger").click();
    await waitAuthForm(page, 10000);
    await waitReadyChip(page, SERVER_NAME, 10000);
    let stored = await settingsFromStorage();
    assert(!stored.session, "session removed after sign out");
    assertEqual(stored.lastClient?.userName, SARA.username, "last username remembered");
    assertEqual(stored.lastClient?.baseUrl, BASE, "last server kept after sign out");
    assertEqual(await field("Username").inputValue(), SARA.username, "username prefilled after sign out");
    assertEqual(await page.locator('[data-testid="client-active-endpoint"]').innerText(), BASE, "saved endpoint shown after sign out");
    assertEqual(await page.locator(".app-shell").count(), 0, "main shell gone after sign out");
    await shot("signed-out");

    await page.locator('[data-testid="client-change-server"]').click();
    await waitOnboarding(page);
    stored = await settingsFromStorage();
    assert(!stored.session && !stored.lastClient, "Change server clears session and saved endpoint");
    assertEqual(await page.locator('[data-testid="client-server-address"]').inputValue(), BASE, "onboarding prefills previous endpoint for editing");
    await shot("change-server-onboarding");

    await page.locator('[data-testid="client-check-server"]').click();
    await waitReadyChip(page, SERVER_NAME, 10000);
    await waitAuthForm(page, 10000);
    stored = await settingsFromStorage();
    assertEqual(stored.lastClient?.baseUrl, BASE, "re-checked endpoint persisted again");
    return "sign out preserved endpoint; Change server cleared and refilled state; re-check persisted";
  });

  // ================================================ 8. change server from Settings
  await step("signed-in Settings Change server disconnects, clears session+endpoint and closes modal back to onboarding prefilled with previous address", async () => {
    await submitLoginOn(page, SARA.username, SARA.password);
    await page.locator(".app-shell").waitFor({ timeout: 20000 });
    await waitOnline(20000);
    await page.locator('button[aria-label="Settings"]').click();
    await page.locator(".modal").waitFor({ timeout: 5000 });
    await page.locator('[data-testid="settings-change-server"]').click();
    await waitOnboarding(page);
    assertEqual(await page.locator(".modal").count(), 0, "settings modal closed after Change server");
    assertEqual(await page.locator(".app-shell").count(), 0, "main shell gone after Change server");
    const stored = await settingsFromStorage();
    assert(!stored.session && !stored.lastClient, "session and saved server cleared from main Settings");
    assertEqual(await page.locator('[data-testid="client-server-address"]').inputValue(), BASE, "previous endpoint prefilled after main Settings Change server");
    return "main Settings Change server disconnected and cleared saved endpoint";
  });

  // Close the main context before isolated context tests.
  await context.close().catch(() => {});
  context = null;
  page = null;

  // ================================================ 9. optional prefill never auto-contacted
  await step("optional build/browser prefill is shown in onboarding with a note, contacts no server on launch, and is only probed after the user presses Check server", async () => {
    const prefillContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const requests = [];
    try {
      await prefillContext.addInitScript(
        ({ key, value }) => {
          localStorage.setItem(key, value);
        },
        { key: ENDPOINT_KEY, value: PREFILL_REMOTE }
      );
      await prefillContext.route("**/*", async (route) => {
        const url = route.request().url();
        if (url.startsWith(web.url)) return route.continue();
        requests.push(url);
        return route.abort("connectionrefused");
      });
      const pp = await prefillContext.newPage();
      await pp.goto(web.url, { waitUntil: "domcontentloaded" });
      await waitOnboarding(pp);
      await pp.locator(".lang-toggle button", { hasText: "English" }).click();
      await waitFor(async () => (await bodyTextOf(pp)).includes("suggested by this build"), "English prefill note", 3000, 100);
      assertEqual(await pp.locator('[data-testid="client-server-address"]').inputValue(), PREFILL_REMOTE, "prefill shown in address field");
      await sleep(700);
      assertEqual(requests.length, 0, `prefill must not be auto-contacted: ${JSON.stringify(requests)}`);
      assertEqual((await settingsFromStorageOn(pp))?.lastClient, undefined, "prefill is not persisted before the user confirms it");

      // User explicitly checks the prefilled address: now it is contacted (HTTPS only).
      await pp.locator('[data-testid="client-check-server"]').click();
      await waitFor(
        async () => {
          const err = await pp.locator(".form-error").innerText().catch(() => "");
          return err.includes("Could not reach the server");
        },
        "user-initiated check of prefilled address fails visibly",
        8000,
        150
      );
      assert(
        requests.some((u) => u.startsWith(`${PREFILL_REMOTE}/api/health`)),
        `user-initiated check should probe prefill over HTTPS: ${JSON.stringify(requests)}`
      );
      assert(requests.every((u) => u.startsWith("https://")), `prefill probe must never use plaintext: ${JSON.stringify(requests)}`);
      assertEqual((await settingsFromStorageOn(pp))?.lastClient, undefined, "failed check does not persist the prefill");
      return "prefill displayed only; zero launch requests; checked only on user action";
    } finally {
      await prefillContext.close().catch(() => {});
    }
  });

  // ================================================ 10. saved endpoint precedence + legacy scheme upgrade
  await step("saved endpoint wins over prefill, upgrades only remote http -> https on the same host, keeps session/user data and never contacts prefill or plaintext", async () => {
    const legacyContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const requests = [];
    const legacySettings = {
      language: "fa",
      session: {
        baseUrl: LEGACY_REMOTE_HTTP,
        token: "legacy-session-token-7f3a",
        user: { id: "legacy-user-1", username: "sara", display_name: "Sara Client", avatar_color: "#5865f2" },
        serverName: "Legacy Siow",
        mode: "client",
      },
      lastClient: {
        baseUrl: LEGACY_REMOTE_HTTP,
        serverName: "Legacy Siow",
        userName: "sara",
        displayName: "Sara Client",
      },
    };
    try {
      await legacyContext.addInitScript(
        ({ key, value }) => {
          localStorage.setItem(key, value);
        },
        { key: ENDPOINT_KEY, value: PREFILL_REMOTE }
      );
      await legacyContext.route("**/*", async (route) => {
        const url = route.request().url();
        if (url.startsWith(web.url)) return route.continue();
        requests.push(url);
        return route.abort("connectionrefused");
      });
      const lp = await legacyContext.newPage();
      await lp.goto(web.url, { waitUntil: "domcontentloaded" });
      await lp.evaluate(
        ([key, value]) => localStorage.setItem(key, value),
        [SETTINGS_KEY, JSON.stringify(legacySettings)]
      );
      await lp.reload({ waitUntil: "domcontentloaded" });
      await lp.locator(".client-conn-card.is-error").waitFor({ timeout: 15000 });
      await waitFor(
        async () => {
          const stored = await settingsFromStorageOn(lp);
          return stored?.session?.baseUrl === "https://legacy.example:8787" && stored?.lastClient?.baseUrl === "https://legacy.example:8787";
        },
        "stored legacy endpoints upgrade to https on the same host",
        8000,
        100
      );
      const stored = await settingsFromStorageOn(lp);
      assertEqual(stored.session.token, legacySettings.session.token, "saved session token preserved");
      assertEqual(stored.session.user.username, "sara", "saved session user preserved");
      assertEqual(stored.session.serverName, "Legacy Siow", "saved session server name preserved");
      assertEqual(stored.lastClient.userName, "sara", "last client username preserved");
      assertEqual(stored.session.mode, "client", "session mode preserved");
      assertEqual(stored.language, "fa", "language preference preserved");
      assert(
        requests.some((u) => u.startsWith("https://legacy.example:8787/api/health")),
        `auto-connect should probe the saved HTTPS endpoint: ${JSON.stringify(requests)}`
      );
      assert(
        !requests.some((u) => u.startsWith("http://legacy.example:8787")),
        `must never contact legacy plaintext: ${JSON.stringify(requests)}`
      );
      assert(
        !requests.some((u) => u.includes("prefill.example")),
        `configured prefill must never be contacted when a saved endpoint exists: ${JSON.stringify(requests)}`
      );
      assertEqual(
        ((await lp.locator('[data-testid="client-unreachable-endpoint"]').innerText()) ?? "").trim(),
        "https://legacy.example:8787",
        "unreachable card shows the saved endpoint (not prefill)"
      );
      assertEqual(await lp.locator('[data-testid="client-server-address"]').count(), 0, "no onboarding form when saved endpoint exists");
      const text = ((await lp.locator("body").innerText()) ?? "").replace(/\s+/g, " ");
      assert(!text.includes("prefill.example"), "prefill address must not leak into saved-endpoint UI");
      return "saved endpoint preserved/upgraded; prefill ignored; no plaintext contact";
    } finally {
      await legacyContext.close().catch(() => {});
    }
  });

  // ================================================ 11. unreachable saved endpoint retry + recovery
  await step("saved endpoint while server is down: unreachable card shows automatic backoff retries and Retry/Change server; when server returns it auto-recovers to ready auth", async () => {
    await server.stop();
    const recoveryContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const recHealth = [];
    try {
      await recoveryContext.addInitScript(
        ([settingsKey, endpointKey, base]) => {
          localStorage.setItem(settingsKey, JSON.stringify({ language: "en", lastClient: { baseUrl: base, serverName: "Recovered", userName: "sara", displayName: "Sara Client" } }));
          localStorage.removeItem(endpointKey);
        },
        [SETTINGS_KEY, ENDPOINT_KEY, BASE]
      );
      const rp = await recoveryContext.newPage();
      rp.on("request", (req) => {
        if (req.url().endsWith("/api/health")) recHealth.push(Date.now());
      });
      await rp.goto(web.url, { waitUntil: "domcontentloaded" });
      await rp.locator(".client-conn-card.is-error").waitFor({ timeout: 15000 });
      const errText = ((await rp.locator(".client-conn-card").innerText()) ?? "").replace(/\s+/g, " ");
      assert(errText.includes("Can't connect right now"), `unreachable title: ${errText}`);
      assert(errText.includes("keeps trying automatically"), "auto-retry copy visible");
      assertEqual(((await rp.locator('[data-testid="client-unreachable-endpoint"]').innerText()) ?? "").trim(), BASE, "unreachable card shows saved endpoint");
      assert((await rp.locator(".client-conn-actions .btn").allInnerTexts()).some((t) => t.includes("Retry")), "Retry button present");
      assert((await rp.locator(".client-conn-actions .btn").allInnerTexts()).some((t) => t.includes("Change server")), "Change server button present");
      const first = recHealth.length;
      await waitFor(() => recHealth.length >= first + 2, "automatic retry probes while unreachable", 9000, 150);
      const times = recHealth.slice();
      const gaps = [];
      for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1]);
      assert(gaps[0] >= 400 && gaps[0] <= 2400, `first auto retry delay ~1s with jitter, got ${gaps[0]} ms`);
      const beforeClick = recHealth.length;
      await rp.locator(".client-conn-actions .btn", { hasText: "Retry" }).click();
      await waitFor(() => recHealth.length > beforeClick, "manual Retry triggers immediate probe", 4000, 100);
      await rp.locator(".client-conn-card.is-error").waitFor({ timeout: 10000 });

      server = await startHeadlessServer({
        dataDir,
        port: PORT,
        name: SERVER_NAME,
        ownerUser: null,
        ownerPass: null,
        maxUploadMb: 5,
      });
      await waitReadyChip(rp, SERVER_NAME, 25000);
      await waitAuthForm(rp, 10000);
      assertEqual(((await rp.locator('[data-testid="client-active-endpoint"]').innerText()) ?? "").trim(), BASE, "ready auth shows recovered saved endpoint");
      const stored = await settingsFromStorageOn(rp);
      assertEqual(stored.lastClient?.userName, "sara", "saved userName preserved through recovery");
      assertEqual(stored.lastClient?.baseUrl, BASE, "saved endpoint preserved through recovery");
      return `unreachable auto-retry (${gaps.length + 1} probes, first gap ${gaps[0]} ms), manual Retry worked, auto-recovered to ready auth`;
    } finally {
      await recoveryContext.close().catch(() => {});
    }
  });

  // ================================================ summary
  const ok = results.every((r) => r.ok);
  fs.writeFileSync(
    REPORT,
    JSON.stringify({ when: new Date().toISOString(), edition: "client", port: PORT, ok, results, stats: statsReport, logs: logs.slice(-200) }, null, 2)
  );
  console.log(`\nClient E2E: ${results.filter((r) => r.ok).length}/${results.length} steps passed`);
  if (!ok) process.exitCode = 1;
}

try {
  await main();
} catch (e) {
  console.error(`\nClient E2E failed: ${e.message}`);
  try {
    fs.writeFileSync(
      REPORT,
      JSON.stringify({ when: new Date().toISOString(), edition: "client", port: PORT, ok: false, results, stats: statsReport, logs: logs.slice(-200) }, null, 2)
    );
  } catch {
    // ignore report failures
  }
  process.exitCode = 1;
} finally {
  try {
    await browser?.close();
  } catch {
    // ignore
  }
  await web?.close().catch(() => {});
  await server?.stop().catch(() => {});
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
  await sleep(100);
}
