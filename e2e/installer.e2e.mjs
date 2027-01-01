#!/usr/bin/env node
// Siow installed-app E2E test: drives the two real NSIS installers
// (dist-installer-tls/Siow-Host-Setup-x64-TLS.exe and
// Siow-Client-Setup-x64-TLS.exe, or SIOW_HOST_INSTALLER /
// SIOW_CLIENT_INSTALLER overrides) on this Windows machine and exercises the
// installed applications through WebView2's CDP endpoint.
//
// Covers, for BOTH editions separately: silent install, installed layout /
// shortcuts / Add-Remove-Programs entry, first launch, edition enforcement
// (host commands rejected in the Client binary), host setup + Host Dashboard,
// invite create/revoke, chat + file upload, graceful close, upgrade install
// that preserves data, relaunch + auto-start/resume, stop/start + owner
// sign-in, recovery from an invalid saved host token, cross-edition chat and
// file exchange, uninstall that removes the program/shortcuts/registry entry
// while keeping user data, and final cleanup of test-generated data.
//
// Usage: node e2e/installer.e2e.mjs
//   SIOW_HOST_INSTALLER / SIOW_CLIENT_INSTALLER  override installer paths
//   SIOW_INSTALLER_ARTIFACTS                       override artifacts directory
// Artifacts: e2e/artifacts/installer-tls/ (screenshots, last-run.log, report JSON)
//
// WARNING: the test reset/cleanup steps wipe the Siow app-data folders for the
// current Windows account (%APPDATA%\com.siow.host|client and the WebView2
// caches). Run it only on a clean/disposable profile, or with production data
// moved out of the way (the safety guard below refuses to wipe a folder that
// contains the production ACME/TLS layout).

import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { chromium } from "playwright-core";
import { ROOT, sleep, assert, assertEqual, waitFor } from "./lib.mjs";

// ------------------------------------------------------------------ constants

const ART = process.env.SIOW_INSTALLER_ARTIFACTS
  ? path.resolve(process.env.SIOW_INSTALLER_ARTIFACTS)
  : path.join(ROOT, "e2e", "artifacts", "installer-tls");
const LOG = path.join(ART, "last-run.log");
const REPORT = path.join(ART, "installer-e2e-report.json");
fs.rmSync(ART, { recursive: true, force: true });
fs.mkdirSync(ART, { recursive: true });

const SERVER_INSTALLER = process.env.SIOW_HOST_INSTALLER
  ? path.resolve(process.env.SIOW_HOST_INSTALLER)
  : path.join(ROOT, "dist-installer-tls", "Siow-Host-Setup-x64-TLS.exe");
const CLIENT_INSTALLER = process.env.SIOW_CLIENT_INSTALLER
  ? path.resolve(process.env.SIOW_CLIENT_INSTALLER)
  : path.join(ROOT, "dist-installer-tls", "Siow-Client-Setup-x64-TLS.exe");

const LOCAL = process.env.LOCALAPPDATA;
const ROAM = process.env.APPDATA;
const SERVER_DIR = path.join(LOCAL, "Siow Host");
const CLIENT_DIR = path.join(LOCAL, "Siow Client");
const SERVER_DATA = path.join(ROAM, "com.siow.host");
const CLIENT_DATA = path.join(ROAM, "com.siow.client");
const SERVER_WEBVIEW = path.join(LOCAL, "com.siow.host");
const CLIENT_WEBVIEW = path.join(LOCAL, "com.siow.client");

const PORT = 8787;
const BASE = `http://127.0.0.1:${PORT}`;
const ADDRESS = `127.0.0.1:${PORT}`;
const SERVER_NAME = "Siow Home";
const OWNER = { username: "owner", display: "Reza Owner", password: "OwnerPass!123" };
const SARA = { username: "sara", display: "Sara Friend", password: "SaraPass!123" };

const MARK = {
  server: "SERVER_BEFORE_UPGRADE_7f3a",
  serverUploadMsg: "SERVER_UPLOAD_BEFORE_UPGRADE_7f3a",
  hostReply: "HOST_REPLY_7f3a",
  clientHello: "CLIENT_HELLO_7f3a",
  clientUploadMsg: "CLIENT_UPLOAD_7f3a",
  clientAfterUpgrade: "CLIENT_AFTER_UPGRADE_7f3a",
};

const HOST_COMMANDS = [
  ["host_start", { config: { serverName: "Rogue", bindAddr: "0.0.0.0", port: 8799, maxUploadMb: 10, tlsCert: "", tlsKey: "", ownerUsername: "hacker", ownerDisplayName: "Hacker", ownerPassword: "HackerPass!123" } }],
  ["host_stop", undefined],
  ["host_status", undefined],
  ["host_create_invite", undefined],
  ["host_list_invites", undefined],
  ["host_revoke_invite", { code: "ABCDEFGH" }],
  ["host_users", undefined],
  ["host_diagnostics", undefined],
  ["host_reload_tls", undefined],
  ["host_add_firewall_rule", { port: PORT, includePublic: false }],
  ["get_public_ip", undefined],
];

// -------------------------------------------------------------------- logging

const results = [];
const stats = {};
const startedAt = new Date().toISOString();
let shotCounter = 0;
const openApps = [];

function log(line) {
  const stamped = `[${new Date().toISOString().slice(11, 23)}] ${line}`;
  console.log(stamped);
  try {
    fs.appendFileSync(LOG, stamped + "\n");
  } catch {
    // ignore
  }
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    results.push({ name, ok: true, ms, detail: detail ?? null });
    log(`PASS  ${name} (${ms} ms)${detail !== undefined && detail !== null ? `  ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
    return detail;
  } catch (e) {
    const ms = Date.now() - t0;
    results.push({ name, ok: false, ms, error: e.message });
    log(`FAIL  ${name} (${ms} ms)\n        ${String(e.message).split("\n").join("\n        ")}`);
    throw e;
  }
}

async function shot(page, name) {
  shotCounter += 1;
  const file = path.join(ART, `${String(shotCounter).padStart(2, "0")}-${name}.png`);
  await page.screenshot({ path: file });
  return file;
}

// ----------------------------------------------------------- generic helpers

function ps(script, timeout = 60000) {
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
  return { status: r.status, out: (r.stdout ?? "").replace(/^\uFEFF/, "").trim(), err: (r.stderr ?? "").trim() };
}

function psJson(script) {
  const r = ps(script);
  if (!r.out) return null;
  try {
    return JSON.parse(r.out);
  } catch {
    return null;
  }
}

const DESKTOP = ps("[Environment]::GetFolderPath('Desktop')").out;
const PROGRAMS = ps("[Environment]::GetFolderPath('Programs')").out;

function regQuery(key) {
  return spawnSync("reg", ["query", key], { encoding: "utf8", windowsHide: true }).status === 0;
}

function uninstallInfo(name) {
  const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${name}`;
  const r = spawnSync("reg", ["query", key], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return null;
  const out = {};
  for (const line of (r.stdout ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s{4}(\S+)\s+REG_\w+\s+(.*)$/);
    if (m) out[m[1]] = m[2].trim();
  }
  return out;
}

function shortcutPaths(label) {
  return {
    desktop: path.join(DESKTOP, `${label}.lnk`),
    startMenu: path.join(PROGRAMS, label, `${label}.lnk`),
    startMenuDir: path.join(PROGRAMS, label),
  };
}

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 400 });
}

function exists(p) {
  return fs.existsSync(p);
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function writeJson(p, value) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(value, null, 2));
}

/**
 * Optional first-run server address prefill for the installed Client Edition.
 * It is only shown in the onboarding form (and never auto-contacted); a saved
 * user choice always takes precedence.
 */
function writeInternalEndpoint(raw) {
  fs.mkdirSync(CLIENT_DATA, { recursive: true });
  fs.writeFileSync(path.join(CLIENT_DATA, "endpoint.txt"), `${raw}\n`, "utf8");
}

function sha256(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function fileInfo(p) {
  const st = fs.statSync(p);
  return { name: path.basename(p), size: st.size, sha256: sha256(p) };
}

function snapshotDir(dir) {
  const out = [];
  const walk = (d, rel) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out.push({ path: r, dir: true });
        walk(p, r);
      } else {
        let size = null;
        try {
          size = fs.statSync(p).size;
        } catch {
          // file may be transient
        }
        out.push({ path: r, size });
      }
    }
  };
  walk(dir, "");
  return out;
}

function settingsFile(dataDir) {
  return path.join(dataDir, "settings.json");
}

async function readSettingsWhen(dataDir, predicate, message, timeout = 15000) {
  let last = null;
  await waitFor(
    () => {
      last = readJson(settingsFile(dataDir));
      return Boolean(last && predicate(last));
    },
    `${message} (last settings: ${JSON.stringify(last)?.slice(0, 500)})`,
    timeout,
    150
  );
  return readJson(settingsFile(dataDir));
}

function tcpOpen(port, host = "127.0.0.1", timeout = 700) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (v) => {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(v);
    };
    socket.setTimeout(timeout, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function httpJson(pathname, { method = "GET", token, body, timeoutMs = 10000 } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(BASE + pathname, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  return { status: res.status, json, text };
}

async function apiHealth() {
  try {
    const r = await httpJson("/api/health", { timeoutMs: 3000 });
    return r.status === 200 ? r.json : null;
  } catch {
    return null;
  }
}

async function downloadAttachment(att, token) {
  const sep = att.url.includes("?") ? "&" : "?";
  const res = await fetch(`${BASE}${att.url}${sep}token=${encodeURIComponent(token)}`, {
    signal: AbortSignal.timeout(15000),
  });
  assertEqual(res.status, 200, `download ${att.filename} HTTP status`);
  return Buffer.from(await res.arrayBuffer());
}

function killStraySiow() {
  const script = `Get-Process -Name siow -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ($_.Path.StartsWith('${LOCAL}\\Siow Host') -or $_.Path.StartsWith('${LOCAL}\\Siow Client')) } | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }`;
  ps(script);
}

function runInstaller(exe, args = ["/S"]) {
  const t0 = Date.now();
  const r = spawnSync(exe, args, { windowsHide: true, timeout: 180000, encoding: "utf8" });
  return {
    status: r.status,
    signal: r.signal,
    ms: Date.now() - t0,
    error: r.error ? String(r.error.message ?? r.error) : null,
    stdout: (r.stdout ?? "").slice(-2000),
    stderr: (r.stderr ?? "").slice(-2000),
  };
}

async function uninstallEdition(label) {
  const dir = path.join(LOCAL, label);
  const un = path.join(dir, "uninstall.exe");
  assert(exists(un), `${label}: uninstall.exe should exist before uninstalling`);
  const res = runInstaller(un);
  const sc = shortcutPaths(label);
  // Tauri's NSIS uninstaller hands off to a copied helper and returns early.
  await waitFor(() => !exists(path.join(dir, "siow.exe")) && !exists(un) && !exists(dir), `${label}: install directory removed`, 90000, 400);
  await waitFor(
    () => !exists(sc.desktop) && !exists(sc.startMenu) && !exists(sc.startMenuDir),
    `${label}: desktop + start menu shortcuts removed`,
    30000,
    300
  );
  await waitFor(() => uninstallInfo(label) === null, `${label}: uninstall registry key removed`, 30000, 300);
  return { exitCode: res.status, ms: res.ms };
}

// ---------------------------------------------------------------- app driver

let nextDebugPort = 9350;

async function launchApp(exePath, label, extraEnv = {}) {
  assert(exists(exePath), `app binary should exist: ${exePath}`);
  const debugPort = ++nextDebugPort;
  const env = {
    ...process.env,
    ...extraEnv,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${debugPort} --remote-allow-origins=*`,
  };
  const child = spawn(exePath, [], { env, stdio: "ignore", windowsHide: false });
  const app = {
    label,
    exePath,
    debugPort,
    child,
    pid: child.pid,
    exited: false,
    exitCode: null,
    browser: null,
    page: null,
    logs: [],
  };
  openApps.push(app);
  child.on("exit", (code) => {
    app.exited = true;
    app.exitCode = code;
  });

  await waitFor(
    async () => {
      if (app.exited) throw new Error(`${label}: app exited early (code ${app.exitCode})`);
      try {
        const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(1200) });
        return r.ok;
      } catch {
        return false;
      }
    },
    `${label}: WebView2 CDP ready on ${debugPort}`,
    45000,
    250
  );

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
  app.browser = browser;
  let page = null;
  await waitFor(
    async () => {
      for (const ctx of browser.contexts()) {
        for (const p of ctx.pages()) {
          const url = p.url();
          if (url.startsWith("devtools://") || url.startsWith("edge://")) continue;
          try {
            const ok = await p.evaluate(
              () => Boolean(document.querySelector("#root") && document.querySelector("#root").children.length > 0)
            );
            if (ok) {
              page = p;
              return true;
            }
          } catch {
            // page not ready yet
          }
        }
      }
      return false;
    },
    `${label}: app page rendered`,
    30000,
    300
  );
  app.page = page;
  page.on("pageerror", (e) => app.logs.push(`PAGEERROR: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") app.logs.push(`console.error: ${m.text()}`);
  });
  log(`launched ${label} (pid ${app.pid}, CDP ${debugPort})`);
  return app;
}

async function closeApp(app) {
  if (!app) return { exited: true, forced: false };
  if (app.exited) {
    try {
      await app.browser?.close();
    } catch {
      // ignore
    }
    return { exited: true, forced: false, code: app.exitCode };
  }
  // WM_CLOSE is a normal window close: Tauri runs its shutdown path.
  ps(`(Get-Process -Id ${app.pid} -ErrorAction SilentlyContinue).CloseMainWindow() | Out-Null`, 15000);
  let forced = false;
  try {
    await waitFor(() => app.exited, `${app.label}: graceful exit`, 9000, 150);
  } catch (e) {
    forced = true;
    spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    await waitFor(() => app.exited, `${app.label}: forced exit`, 6000, 150);
  }
  try {
    await app.browser?.close();
  } catch {
    // ignore
  }
  await sleep(400);
  log(`closed ${app.label} (code ${app.exitCode}${forced ? ", forced" : ", graceful"})`);
  return { exited: true, forced, code: app.exitCode };
}

async function tinvoke(page, cmd, args) {
  return page.evaluate(
    ([c, a]) => window.__TAURI_INTERNALS__.invoke(c, a === undefined ? undefined : a),
    [cmd, args]
  );
}

async function tryInvoke(page, cmd, args) {
  return page.evaluate(
    async ([c, a]) => {
      try {
        const value = await window.__TAURI_INTERNALS__.invoke(c, a === undefined ? undefined : a);
        return { ok: true, value };
      } catch (e) {
        return { ok: false, error: typeof e === "string" ? e : String(e?.message ?? JSON.stringify(e)) };
      }
    },
    [cmd, args]
  );
}

// ------------------------------------------------------------------ UI helpers

const sel = {
  composer: "textarea.composer-input",
  fileInput: '.composer input[type="file"]',
  messages: ".messages-inner .msg",
  welcomeInner: ".welcome-inner",
  appShell: ".app-shell",
  dash: ".modal .dash",
};

function msgLocator(page, text) {
  return page.locator(sel.messages, { has: page.locator(".msg-text", { hasText: text }) });
}

async function waitCommitted(page, text, timeout = 20000) {
  await waitFor(
    async () => {
      const loc = msgLocator(page, text).first();
      if ((await loc.count()) === 0) return false;
      const cls = (await loc.getAttribute("class")) ?? "";
      return !cls.includes("msg-pending") && !cls.includes("msg-failed");
    },
    `message "${text}" should be committed`,
    timeout,
    200
  );
}

async function sendChat(page, text) {
  const ta = page.locator(sel.composer);
  await ta.waitFor({ timeout: 10000 });
  await ta.fill(text);
  await ta.press("Enter");
}

async function waitOnline(page, timeout = 30000) {
  await page.locator(sel.appShell).waitFor({ timeout });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout });
  await page.locator(sel.composer).waitFor({ timeout });
}

function field(page, label) {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page
    .locator("label.field", { has: page.locator("span", { hasText: new RegExp(`^${esc}$`) }) })
    .locator("input, select, textarea")
    .first();
}

async function bodyText(page) {
  try {
    return (await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 1400);
  } catch {
    return "<unavailable>";
  }
}

async function memberNames(page) {
  return (await page.locator(".members-sidebar .member-row:not(.offline) .member-name").allInnerTexts()).map((s) => s.trim());
}

async function openHostDashboard(page) {
  await page.locator('button[aria-label="Host dashboard"]').first().click();
  const modal = page.locator(".modal", { has: page.locator(".dash") });
  await modal.waitFor({ timeout: 8000 });
  return modal;
}

async function closeModal(modal) {
  await modal.locator(".modal-head-extra > button.icon-btn:last-child").click();
  await modal.waitFor({ state: "detached", timeout: 8000 });
}

async function uploadAndSend(page, filePath, text) {
  const base = path.basename(filePath);
  await page.locator(sel.fileInput).setInputFiles(filePath);
  // Wait until the upload finished and the pending attachment chip is shown
  // (an in-progress upload chip has the extra class `upload`).
  await page
    .locator(".composer-attachments .att-chip:not(.upload)", { hasText: base })
    .first()
    .waitFor({ timeout: 20000 });
  await waitFor(
    async () => (await page.locator(".composer-attachments .att-chip.upload").count()) === 0,
    "upload chip leaves the uploading state",
    15000,
    150
  );
  await page.locator(sel.composer).fill(text);
  await page.locator("button.composer-send").click();
  await waitFor(
    async () => (await page.locator(".composer-attachments .att-chip").count()) === 0,
    "composer cleared after sending attachment message",
    10000,
    150
  );
  await waitFor(
    async () => {
      const loc = msgLocator(page, text).first();
      if ((await loc.count()) === 0) return false;
      const cls = (await loc.getAttribute("class")) ?? "";
      if (cls.includes("msg-pending") || cls.includes("msg-failed")) return false;
      return (await loc.locator(".att-file-name", { hasText: base }).count()) > 0;
    },
    `attachment message "${text}" should be committed with a file card for ${base}`,
    25000,
    250
  );
}

async function serverMessages(token) {
  const channels = (await httpJson("/api/channels", { token })).json;
  const general = channels.find((c) => c.name === "general") ?? channels.find((c) => c.kind === "text");
  const msgs = (await httpJson(`/api/channels/${encodeURIComponent(general.id)}/messages?limit=100`, { token })).json;
  return { channels, general, msgs };
}

function findAttachment(msgs, marker, filename) {
  const msg = msgs.find((m) => m.content === marker);
  assert(msg, `message with marker "${marker}" should exist on the server`);
  const att = (msg.attachments ?? []).find((a) => a.filename === filename);
  assert(att, `attachment "${filename}" should be on message "${marker}"`);
  return att;
}

function verifyServerLayout() {
  const dir = SERVER_DIR;
  assert(exists(path.join(dir, "siow.exe")), "server: siow.exe installed");
  assert(exists(path.join(dir, "siow-server.exe")), "server: siow-server.exe installed alongside siow.exe");
  assert(exists(path.join(dir, "uninstall.exe")), "server: uninstall.exe installed");
  const sc = shortcutPaths("Siow Host");
  assert(exists(sc.desktop), `server: desktop shortcut ${sc.desktop}`);
  assert(exists(sc.startMenu), `server: start menu shortcut ${sc.startMenu}`);
  const info = uninstallInfo("Siow Host");
  assert(info, "server: uninstall registry key exists");
  assertEqual(info.DisplayName, "Siow Host", "server: DisplayName");
  assertEqual(info.DisplayVersion, "1.0.0", "server: DisplayVersion");
  assert((info.InstallLocation ?? "").toLowerCase().includes("siow host"), `server: InstallLocation ${info.InstallLocation}`);
  assert((info.UninstallString ?? "").toLowerCase().includes("uninstall.exe"), `server: UninstallString ${info.UninstallString}`);
  assertEqual(info.MainBinaryName, "siow.exe", "server: MainBinaryName");
  return { files: snapshotDir(dir), shortcutDesktop: sc.desktop, shortcutStartMenu: sc.startMenu, registry: info };
}

function verifyClientLayout() {
  const dir = CLIENT_DIR;
  assert(exists(path.join(dir, "siow.exe")), "client: siow.exe installed");
  assert(exists(path.join(dir, "uninstall.exe")), "client: uninstall.exe installed");
  assert(!exists(path.join(dir, "siow-server.exe")), "client: siow-server.exe must NOT be installed");
  const sc = shortcutPaths("Siow Client");
  assert(exists(sc.desktop), `client: desktop shortcut ${sc.desktop}`);
  assert(exists(sc.startMenu), `client: start menu shortcut ${sc.startMenu}`);
  const info = uninstallInfo("Siow Client");
  assert(info, "client: uninstall registry key exists");
  assertEqual(info.DisplayName, "Siow Client", "client: DisplayName");
  assertEqual(info.DisplayVersion, "1.0.0", "client: DisplayVersion");
  assert((info.InstallLocation ?? "").toLowerCase().includes("siow client"), `client: InstallLocation ${info.InstallLocation}`);
  assert((info.UninstallString ?? "").toLowerCase().includes("uninstall.exe"), `client: UninstallString ${info.UninstallString}`);
  assertEqual(info.MainBinaryName, "siow.exe", "client: MainBinaryName");
  return { files: snapshotDir(dir), shortcutDesktop: sc.desktop, shortcutStartMenu: sc.startMenu, registry: info };
}

async function checkHostSidebar(page, expectedUsers) {
  await waitFor(
    async () => {
      const mode = (await page.locator(".sidebar .server-head-mode").innerText()).replace(/\s+/g, " ");
      const name = (await page.locator(".sidebar .server-head-name").innerText()).trim();
      return name === SERVER_NAME && mode.includes("Hosting") && mode.includes(`${expectedUsers}/5`);
    },
    `host sidebar shows ${SERVER_NAME} Hosting ${expectedUsers}/5`,
    15000,
    200
  );
  assert((await page.locator('button[aria-label="Host dashboard"]').count()) >= 1, "host dashboard button visible in server UI");
  assertEqual((await page.locator(".user-dock-name").innerText()).trim(), OWNER.display, "host user dock shows owner display name");
}

async function checkClientSidebar(page, display, tag, expectedUsers) {
  await waitFor(
    async () => {
      const mode = (await page.locator(".sidebar .server-head-mode").innerText()).replace(/\s+/g, " ");
      const name = (await page.locator(".sidebar .server-head-name").innerText()).trim();
      return name === SERVER_NAME && mode.includes("Member") && mode.includes(`${expectedUsers}/5`);
    },
    `client sidebar shows ${SERVER_NAME} Member ${expectedUsers}/5`,
    15000,
    200
  );
  assertEqual((await page.locator(".user-dock-name").innerText()).trim(), display, "client user dock display name");
  assertEqual((await page.locator(".user-dock-tag").innerText()).trim(), tag, "client user dock tag");
  assertEqual(await page.locator('button[aria-label="Host dashboard"]').count(), 0, "client UI must not show Host dashboard button");
  const sidebarText = await page.locator(".sidebar").innerText();
  assert(!sidebarText.includes("Host dashboard") && !sidebarText.includes("Hosting"), "client sidebar has no hosting controls");
  assertEqual(await page.locator("button.composer-attach").count(), 1, "client composer attach button present");
}

// ---------------------------------------------------------------- test state

const FIXTURES = path.join(ART, "fixtures");
fs.mkdirSync(FIXTURES, { recursive: true });
const UPGRADE_FILE = path.join(FIXTURES, "upgrade-proof.txt");
const UPGRADE_CONTENT = Buffer.from(`Siow upgrade proof\r\nmarker=${MARK.serverUploadMsg}\r\n0123456789\r\n`, "utf8");
fs.writeFileSync(UPGRADE_FILE, UPGRADE_CONTENT);
const CLIENT_FILE = path.join(FIXTURES, "client-proof.txt");
const CLIENT_CONTENT = Buffer.from(`Siow client proof\r\nmarker=${MARK.clientUploadMsg}\r\nabcdefghij\r\n`, "utf8");
fs.writeFileSync(CLIENT_FILE, CLIENT_CONTENT);

let serverApp = null;
let clientApp = null;
let cp = null;
let hostToken = "";
let clientToken = "";
let clientInvite = "";
let serverSettingsBeforeUpgrade = null;
let serverFilesBeforeUpgrade = null;
let clientSettingsBeforeUpgrade = null;

// ============================================================================

async function main() {
  log("Siow installed-app E2E starting");
  assert(exists(SERVER_INSTALLER), `Server installer missing: ${SERVER_INSTALLER}`);
  assert(exists(CLIENT_INSTALLER), `Client installer missing: ${CLIENT_INSTALLER}`);
  stats.installers = { server: fileInfo(SERVER_INSTALLER), client: fileInfo(CLIENT_INSTALLER) };
  stats.environment = {
    platform: `${os.type()} ${os.release()} ${os.arch()}`,
    hostname: os.hostname(),
    node: process.version,
    desktop: DESKTOP,
    programs: PROGRAMS,
    port: PORT,
  };
  log(`installers: server=${stats.installers.server.size}B sha256=${stats.installers.server.sha256.slice(0, 16)}... client=${stats.installers.client.size}B sha256=${stats.installers.client.sha256.slice(0, 16)}...`);
  log(`desktop=${DESKTOP} programs=${PROGRAMS}`);

  // ------------------------------------------------------------ reset to clean
  await step("reset: machine is clean (no Siow installs, shortcuts, registry keys, app data or listeners on 8787)", async () => {
    // Safety guard: this suite deletes the current account's Siow app-data
    // folders and uninstalls Siow Host/Siow Client. Refuse to touch any machine
    // that already has a Siow install or data directory, including the legacy
    // "Siow Server" / com.siow.server owner state, which this suite never reads
    // or modifies. Run only in a clean disposable Windows VM/profile.
    const existingPaths = [
      SERVER_DIR,
      CLIENT_DIR,
      SERVER_DATA,
      CLIENT_DATA,
      SERVER_WEBVIEW,
      CLIENT_WEBVIEW,
      path.join(LOCAL, "Siow Server"),
      path.join(ROAM, "com.siow.server"),
    ].filter((p) => exists(p));
    const existingKeys = ["Siow Host", "Siow Client", "Siow Server"].filter((label) => uninstallInfo(label) !== null);
    if (existingPaths.length || existingKeys.length) {
      throw new Error(
        `refusing to reset existing Siow installs/data (dirs: ${existingPaths.join(", ") || "none"}; registry: ${existingKeys.join(", ") || "none"}). Run the destructive installer E2E only in a clean disposable Windows VM/profile.`
      );
    }
    const existingSettings = readJson(path.join(SERVER_DATA, "settings.json"));
    const hasTlsConfig = Boolean(existingSettings?.host?.tlsCert || existingSettings?.host?.tlsKey);
    if (exists(path.join(SERVER_DATA, "acme")) || hasTlsConfig) {
      throw new Error(
        `refusing to wipe ${SERVER_DATA}: it contains a live ACME/TLS deployment. Move production app data aside before running the installer E2E.`
      );
    }
    killStraySiow();
    await sleep(600);
    for (const label of ["Siow Host", "Siow Client"]) {
      const dir = path.join(LOCAL, label);
      if (exists(path.join(dir, "uninstall.exe"))) {
        log(`reset: removing pre-existing ${label} installation`);
        spawnSync(path.join(dir, "uninstall.exe"), ["/S"], { windowsHide: true, timeout: 60000 });
        await waitFor(() => !exists(dir), `reset: ${label} install dir removed`, 60000, 400).catch(() => {});
        await sleep(600);
      }
      rmrf(dir);
      const sc = shortcutPaths(label);
      try {
        fs.rmSync(sc.desktop, { force: true });
      } catch {
        // ignore
      }
      rmrf(sc.startMenuDir);
      const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${label}`;
      if (regQuery(key)) spawnSync("reg", ["delete", key, "/f"], { windowsHide: true });
    }
    rmrf(SERVER_DATA);
    rmrf(CLIENT_DATA);
    rmrf(SERVER_WEBVIEW);
    rmrf(CLIENT_WEBVIEW);
    await waitFor(async () => !(await tcpOpen(PORT)), `TCP port ${PORT} free`, 12000, 300);
    assert(!exists(SERVER_DIR), "Siow Host install dir absent");
    assert(!exists(CLIENT_DIR), "Siow Client install dir absent");
    assert(!exists(path.join(DESKTOP, "Siow Host.lnk")) && !exists(path.join(DESKTOP, "Siow Client.lnk")), "Siow shortcuts absent from desktop");
    assert(!exists(path.join(PROGRAMS, "Siow Host")) && !exists(path.join(PROGRAMS, "Siow Client")), "Siow start menu folders absent");
    assert(uninstallInfo("Siow Host") === null && uninstallInfo("Siow Client") === null, "Siow uninstall keys absent");
    assert(!exists(SERVER_DATA) && !exists(CLIENT_DATA), "Siow app data absent");
    return "clean";
  });

  // ============================================================ SIOW HOST
  await step("server: silent install places siow.exe + siow-server.exe, desktop/start-menu shortcuts and an Add/Remove Programs entry", async () => {
    const r = runInstaller(SERVER_INSTALLER);
    stats.serverInstallMs = r.ms;
    assertEqual(r.status, 0, `server installer exit code (error=${r.error} stderr=${r.stderr})`);
    await waitFor(() => exists(path.join(SERVER_DIR, "siow.exe")) && exists(path.join(SERVER_DIR, "siow-server.exe")), "server files installed", 15000, 200);
    const layout = verifyServerLayout();
    return { installMs: r.ms, files: layout.files.map((f) => `${f.path}${f.dir ? "/" : `(${f.size})`}`).join(", "), version: layout.registry.DisplayVersion };
  });

  serverApp = await launchApp(path.join(SERVER_DIR, "siow.exe"), "server");
  let sp = serverApp.page;

  await step("server: first launch boots in Persian/RTL by default, shows Welcome with both mode cards, and the language toggle switches to English/LTR", async () => {
    await sp.locator(sel.welcomeInner).waitFor({ timeout: 20000 });
    await sp.locator(".welcome-title").waitFor({ timeout: 10000 });
    const info = await tinvoke(sp, "get_app_info");
    stats.serverAppInfo = info;
    assertEqual(info.version, "1.0.0", "server app version");
    assertEqual(path.resolve(info.dataDir).toLowerCase(), path.resolve(SERVER_DATA).toLowerCase(), "server dataDir");
    assertEqual(path.resolve(info.serverDir).toLowerCase(), path.resolve(SERVER_DATA, "server").toLowerCase(), "server serverDir");
    assertEqual(info.settingsPath.toLowerCase(), path.join(SERVER_DATA, "settings.json").toLowerCase(), "server settingsPath");
    const st = await tinvoke(sp, "host_status");
    assertEqual(st.running, false, "host_status before setup");
    assertEqual(await sp.evaluate(() => document.documentElement.lang), "fa", "default html lang");
    assertEqual(await sp.evaluate(() => document.documentElement.dir), "rtl", "default html dir");
    assertEqual(await sp.locator(".welcome-title").innerText(), "به Siow خوش آمدید", "Persian welcome title");
    assertEqual(await sp.locator(".welcome-cards .mode-card").count(), 2, "server welcome mode cards (Persian)");
    await shot(sp, "server-welcome-fa");

    // Switch to English with the in-app language toggle.
    await sp.locator(".lang-toggle button", { hasText: "English" }).click();
    await waitFor(
      async () => (await sp.evaluate(() => document.documentElement.lang)) === "en",
      "language toggle switches document to English",
      5000,
      100
    );
    assertEqual(await sp.evaluate(() => document.documentElement.dir), "ltr", "html dir after English toggle");
    assertEqual(await sp.locator(".welcome-title").innerText(), "Welcome to Siow", "welcome title in English");
    assertEqual(await sp.locator(".welcome-cards.single").count(), 0, "server welcome is not single-card");
    const text = (await sp.locator(sel.welcomeInner).innerText()).replace(/\s+/g, " ");
    for (const needle of ["Host a server", "Set up my server", "Join a friend", "Connect to a server"]) {
      assert(text.includes(needle), `server welcome should include "${needle}"`);
    }
    assert(!text.includes("Start your server"), "fresh server should offer setup, not continue");
    const saved = await readSettingsWhen(SERVER_DATA, (s) => s.language === "en", "language choice persisted to settings.json");
    assertEqual(saved.language, "en", "persisted language");
    await shot(sp, "server-welcome");
    return "default fa/RTL -> English/LTR; 2 mode cards, host_status not running";
  });

  await step("server: Host Setup shows defaults (port 8787, bind 0.0.0.0, auto-start), requires HTTPS on all interfaces, and creates a localhost dev server for the test", async () => {
    await sp.getByRole("button", { name: "Set up my server" }).click();
    await sp.locator(".setup-inner h1").waitFor({ timeout: 8000 });
    assertEqual((await sp.locator(".setup-inner h1").innerText()).trim(), "Set up your private server", "host setup heading");
    assertEqual(await field(sp, "Server name").inputValue(), "Siow", "default server name");
    assertEqual(await field(sp, "Port").inputValue(), "8787", "default port");
    assertEqual(await field(sp, "Listen on").inputValue(), "0.0.0.0", "default bind address");
    assertEqual(await field(sp, "Maximum attachment size (MB)").inputValue(), "100", "default max upload MB");
    assertEqual(await field(sp, "Public address friends will use (optional)").inputValue(), "", "default public endpoint empty");
    assertEqual(await field(sp, "Maximum active members").inputValue(), "5", "default max active members");
    assertEqual(await field(sp, "Certificate file (.pem / .crt)").inputValue(), "", "TLS cert default empty");
    assertEqual(await field(sp, "Private key file (.pem / .key)").inputValue(), "", "TLS key default empty");
    const formText = (await sp.locator(".setup-form").innerText()).replace(/\s+/g, " ");
    assert(formText.includes("Default: 8787."), "port hint mentions default 8787");
    assert(formText.includes("HTTPS certificates are required for network access"), "TLS-required alert shown on 0.0.0.0 without certificates");
    assert(!(await sp.locator(".insecure-box input[type=checkbox]").count()), "plain HTTP acknowledgement not offered on all interfaces");
    assertEqual(await sp.locator(".setup-form > label.check input[type=checkbox]").isChecked(), true, "auto-start checkbox default");

    // Plain HTTP is only allowed on loopback. Select "This computer only" for
    // this local end-to-end test (no real certificate is installed here).
    await field(sp, "Listen on").selectOption("127.0.0.1");
    const loopbackText = (await sp.locator(".setup-form").innerText()).replace(/\s+/g, " ");
    assert(loopbackText.includes("Plain HTTP on this computer only (local development)"), "loopback plain HTTP warning shown when no TLS");
    const allowInsecure = sp.locator(".insecure-box input[type=checkbox]");
    assertEqual(await allowInsecure.isChecked(), false, "plain HTTP acknowledgement must start unchecked");

    await field(sp, "Server name").fill(SERVER_NAME);
    await field(sp, "Your display name").fill(OWNER.display);
    await field(sp, "Username").fill(OWNER.username);
    await field(sp, "Password").fill(OWNER.password);
    await field(sp, "Confirm password").fill(OWNER.password);
    await allowInsecure.check();
    await shot(sp, "server-setup-filled");

    await sp.getByRole("button", { name: "Create & start server" }).click();
    try {
      await sp.locator(sel.appShell).waitFor({ timeout: 45000 });
    } catch (e) {
      const err = await sp.locator(".form-error").allInnerTexts().catch(() => []);
      throw new Error(`host create did not enter the app: ${e.message}; form errors: ${JSON.stringify(err)}; body: ${await bodyText(sp)}`);
    }
    await waitOnline(sp, 30000);
    const health = await waitFor(() => apiHealth(), "health endpoint reachable after host create", 15000, 300);
    assertEqual(health.ok, true, "health.ok");
    assertEqual(health.name, SERVER_NAME, "health.name");
    assertEqual(health.version, "1.0.0", "health.version");
    assertEqual(health.users, 1, "health.users after create");
    assertEqual(health.max_users, 5, "health.max_users");
    assertEqual(health.secure, false, "health.secure (plain HTTP)");
    assertEqual((await sp.locator(".chat-head h2").innerText()).trim(), "general", "default channel");
    return "server started, health OK (users 1/5)";
  });

  await step("server: listening on 127.0.0.1:8787 (loopback dev plaintext), data files/settings persisted, dashboard shows running status + diagnostics", async () => {
    const conns = psJson(`@(Get-NetTCPConnection -State Listen -LocalPort ${PORT} -ErrorAction SilentlyContinue) | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress`);
    const list = Array.isArray(conns) ? conns : conns ? [conns] : [];
    assert(list.length > 0, "no listener on TCP 8787");
    assert(list.some((c) => c.LocalAddress === "127.0.0.1" && Number(c.LocalPort) === PORT), `expected 127.0.0.1:8787 listener, got ${JSON.stringify(list)}`);
    assert(list.some((c) => Number(c.OwningProcess) === serverApp.pid), `listener should belong to installed siow.exe pid ${serverApp.pid}, got ${JSON.stringify(list)}`);
    stats.listeners = list;

    assert(exists(path.join(SERVER_DATA, "server", "siow.db")), "server/siow.db created");
    assert(exists(path.join(SERVER_DATA, "server", "files")), "server/files created");

    const settings = await readSettingsWhen(
      SERVER_DATA,
      (s) => s.host?.configured === true && s.session?.mode === "host" && Boolean(s.session?.token),
      "server settings saved with host config + host session"
    );
    stats.serverSettingsAfterSetup = {
      language: settings.language,
      autoStart: settings.autoStart,
      host: settings.host,
      session: { mode: settings.session.mode, baseUrl: settings.session.baseUrl, user: settings.session.user, serverName: settings.session.serverName },
    };
    assertEqual(settings.language, "en", "saved language");
    assertEqual(settings.autoStart, true, "saved autoStart");
    assertEqual(settings.host.configured, true, "host.configured");
    assertEqual(settings.host.serverName, SERVER_NAME, "host.serverName");
    assertEqual(settings.host.port, 8787, "host.port");
    assertEqual(settings.host.bindAddr, "127.0.0.1", "host.bindAddr");
    assertEqual(settings.host.maxUploadMb, 100, "host.maxUploadMb");
    assertEqual(settings.host.maxUsers, 5, "host.maxUsers");
    assertEqual(settings.host.publicEndpoint ?? "", "", "host.publicEndpoint empty");
    assertEqual(settings.host.tlsCert, "", "host.tlsCert");
    assertEqual(settings.host.tlsKey, "", "host.tlsKey");
    assertEqual(settings.host.ownerUsername, OWNER.username, "host.ownerUsername");
    assertEqual(settings.session.baseUrl, BASE, "host session baseUrl");
    assertEqual(settings.session.serverName, SERVER_NAME, "host session serverName");
    assertEqual(settings.session.user.username, OWNER.username, "host session user");
    hostToken = settings.session.token;

    const me = await httpJson("/api/me", { token: hostToken });
    assertEqual(me.status, 200, "/api/me with saved host token");
    assertEqual(me.json.user.is_owner, true, "owner flag");
    assertEqual(me.json.server.name, SERVER_NAME, "/api/me server name");

    await checkHostSidebar(sp, 1);
    await shot(sp, "server-main");

    const dash = await openHostDashboard(sp);
    await dash.locator(".diag-list").waitFor({ timeout: 25000 });
    const dashText = (await dash.innerText()).replace(/\s+/g, " ");
    for (const needle of [
      "Host dashboard",
      "Running",
      SERVER_NAME,
      "TCP port 8787",
      "Members (1/5)",
      "Invitation codes",
      "Network diagnostics",
      "Local TCP port 8787 accepts connections",
      "Local health check on TCP port 8787 passed",
      "Windows Firewall (inbound TCP 8787)",
      "Active Windows network profiles",
      "Router port forwarding (TCP 8787 for friends outside your home)",
      "Optional TURN relay (coturn on your own computer)",
      "CGNAT and restrictive ISPs",
      "Data folder",
    ]) {
      assert(dashText.includes(needle), `dashboard should include "${needle}"; text=${dashText.slice(0, 1800)}`);
    }
    assert(dashText.includes(`${SERVER_DATA}\\server`), "dashboard shows the server data folder path");
    assertEqual(await dash.locator("button", { hasText: "Create firewall rule" }).count(), 1, "firewall button present");

    const diag = await tinvoke(sp, "host_diagnostics");
    stats.diagnostics = {
      running: diag.running,
      port: diag.port,
      bindAddr: diag.bindAddr,
      tls: diag.tls,
      dataDir: diag.dataDir,
      localTcpListening: diag.localTcpListening,
      localHttpHealthy: diag.localHttpHealthy,
      firewallRulePresent: diag.firewallRulePresent,
      firewallRuleName: diag.firewallRuleName,
      lanChecks: diag.lanChecks?.length ?? 0,
      networkProfiles: diag.networkProfiles?.length ?? 0,
      hasPublicProfile: diag.hasPublicProfile,
      stats: diag.stats,
    };
    assertEqual(diag.running, true, "host_diagnostics.running");
    assertEqual(diag.port, 8787, "host_diagnostics.port");
    assertEqual(diag.bindAddr, "127.0.0.1", "host_diagnostics.bindAddr");
    assertEqual(diag.localTcpListening, true, "diagnostics localTcpListening");
    assertEqual(diag.localHttpHealthy, true, "diagnostics localHttpHealthy");
    assertEqual(diag.firewallRuleName, "Siow Host (TCP 8787)", "diagnostics firewallRuleName");
    assert(Array.isArray(diag.networkProfiles), "networkProfiles array");
    await shot(sp, "server-dashboard");
    await closeModal(dash);
    return {
      firewallRulePresent: diag.firewallRulePresent,
      lanChecks: diag.lanChecks?.length ?? 0,
      networkProfiles: diag.networkProfiles?.length ?? 0,
      uptimeSecs: diag.stats?.uptime_secs,
    };
  });

  await step("server: Host Dashboard creates and revokes invitation codes; one valid code kept for the Client test", async () => {
    const dash = await openHostDashboard(sp);
    const uiCodes = async () => (await dash.locator(".invite-row .invite-code").allInnerTexts()).map((s) => s.trim());
    // Let the dashboard's initial refresh settle so it cannot overwrite the list we create.
    await dash.locator(".diag-list").waitFor({ timeout: 25000 });
    await waitFor(async () => (await dash.locator(".invite-row").count()) >= 1, "initial active invite row visible", 10000, 150);
    await sleep(400);
    const baseline = await uiCodes();
    for (const c of baseline) assert(/^[A-Z2-9]{8}$/.test(c), `baseline invite code format: ${c}`);
    const baselineApi = await tinvoke(sp, "host_list_invites");
    assertEqual(
      JSON.stringify(baselineApi.map((i) => i.code).sort()),
      JSON.stringify(baseline.slice().sort()),
      "dashboard rows match host_list_invites when opened"
    );
    const createBtn = dash.locator("button", { hasText: "New invite code" });

    await createBtn.click();
    let firstCode = "";
    await waitFor(
      async () => {
        const codes = await uiCodes();
        if (codes.length !== baseline.length + 1) return false;
        const fresh = codes.filter((c) => !baseline.includes(c));
        if (fresh.length !== 1) return false;
        firstCode = fresh[0];
        return true;
      },
      "first new invite row appears",
      10000,
      150
    );
    assert(/^[A-Z2-9]{8}$/.test(firstCode), `new invite code format: ${firstCode}`);

    await createBtn.click();
    let secondCode = "";
    await waitFor(
      async () => {
        const codes = await uiCodes();
        if (codes.length !== baseline.length + 2) return false;
        const fresh = codes.filter((c) => !baseline.includes(c) && c !== firstCode);
        if (fresh.length !== 1) return false;
        secondCode = fresh[0];
        return true;
      },
      "second new invite row appears",
      10000,
      150
    );
    assert(/^[A-Z2-9]{8}$/.test(secondCode) && secondCode !== firstCode, `second invite code ${secondCode}`);

    const firstRow = dash.locator(".invite-row", { hasText: firstCode }).first();
    await firstRow.locator("button.icon-btn.danger").click();
    await waitFor(
      async () => {
        const codes = await uiCodes();
        return codes.length === baseline.length + 1 && !codes.includes(firstCode) && codes.includes(secondCode);
      },
      "first new invite removed from dashboard after revoke",
      10000,
      150
    );

    const inv = await tinvoke(sp, "host_list_invites");
    const invCodes = inv.map((i) => i.code).sort();
    const expected = [...baseline, secondCode].sort();
    assertEqual(JSON.stringify(invCodes), JSON.stringify(expected), "host_list_invites after create x2 + revoke");
    assert(!invCodes.includes(firstCode), "revoked invite gone from host_list_invites");
    const apiInv = await httpJson("/api/invites", { token: hostToken });
    assertEqual(apiInv.status, 200, "GET /api/invites");
    assertEqual(
      JSON.stringify(apiInv.json.map((i) => i.code).sort()),
      JSON.stringify(expected),
      "GET /api/invites matches dashboard"
    );
    clientInvite = secondCode;
    stats.invites = { baseline, created: [firstCode, secondCode], revoked: firstCode, keptForClient: secondCode };
    await shot(sp, "server-dashboard-invites");
    await closeModal(dash);
    await waitFor(async () => (await sp.locator(sel.dash).count()) === 0, "dashboard closed", 5000, 150);
    return `baseline ${baseline.join(",")}; created ${firstCode}, ${secondCode}; revoked ${firstCode}; kept ${secondCode}`;
  });

  await step("server: chat message + file upload through the UI; API download is byte-exact and file is stored under server/files", async () => {
    await sendChat(sp, MARK.server);
    await waitCommitted(sp, MARK.server, 15000);
    await uploadAndSend(sp, UPGRADE_FILE, MARK.serverUploadMsg);

    const { general, msgs } = await serverMessages(hostToken);
    const att = findAttachment(msgs, MARK.serverUploadMsg, "upgrade-proof.txt");
    assertEqual(att.size, UPGRADE_CONTENT.length, "uploaded attachment size");
    const bytes = await downloadAttachment(att, hostToken);
    assert(bytes.equals(UPGRADE_CONTENT), "downloaded server upload must equal original bytes");
    const filesSnapshot = snapshotDir(path.join(SERVER_DATA, "server", "files"));
    assert(filesSnapshot.some((f) => !f.dir && f.size === UPGRADE_CONTENT.length), `upload should be stored under server/files: ${JSON.stringify(filesSnapshot)}`);
    stats.serverUpload = { channel: general.name, attachmentId: att.id, filename: att.filename, size: att.size, filesDir: filesSnapshot };
    await shot(sp, "server-chat-upload");
    return `attachment ${att.id} (${att.size} B) byte-exact; files dir: ${filesSnapshot.map((f) => f.path).join(", ")}`;
  });

  await step("server: graceful window close stops the server (port 8787 closed); silent upgrade over the existing install keeps files, settings, DB and uploads", async () => {
    const fin = await closeApp(serverApp);
    assertEqual(fin.forced, false, "server app should close gracefully");
    assertEqual(fin.code, 0, "server app exit code on graceful close");
    await waitFor(async () => !(await tcpOpen(PORT)), "port 8787 closed after app exit", 10000, 200);
    assertEqual(await apiHealth(), null, "health endpoint unreachable after close");

    serverSettingsBeforeUpgrade = readJson(settingsFile(SERVER_DATA));
    serverFilesBeforeUpgrade = snapshotDir(path.join(SERVER_DATA, "server"));
    assert(serverFilesBeforeUpgrade.some((f) => f.path === "siow.db"), "siow.db present before upgrade");

    const r = runInstaller(SERVER_INSTALLER);
    stats.serverUpgradeMs = r.ms;
    assertEqual(r.status, 0, `server upgrade installer exit code (error=${r.error} stderr=${r.stderr})`);
    await waitFor(() => exists(path.join(SERVER_DIR, "siow.exe")) && exists(path.join(SERVER_DIR, "siow-server.exe")), "server files after upgrade", 15000, 200);
    verifyServerLayout();
    const afterSettings = readJson(settingsFile(SERVER_DATA));
    assertEqual(JSON.stringify(afterSettings), JSON.stringify(serverSettingsBeforeUpgrade), "settings.json must be unchanged after upgrade install");
    const afterFiles = snapshotDir(path.join(SERVER_DATA, "server"));
    assertEqual(JSON.stringify(afterFiles), JSON.stringify(serverFilesBeforeUpgrade), "server data folder must be unchanged by upgrade install");
    return `upgrade install ${r.ms} ms; data + settings preserved`;
  });

  serverApp = await launchApp(path.join(SERVER_DIR, "siow.exe"), "server-after-upgrade");
  sp = serverApp.page;

  await step("server: relaunch auto-starts the server and resumes the saved host session; history and uploaded file survive the upgrade", async () => {
    try {
      await sp.locator(sel.appShell).waitFor({ timeout: 45000 });
    } catch (e) {
      throw new Error(`expected auto-start + session resume after relaunch: ${e.message}; body: ${await bodyText(sp)}`);
    }
    await waitOnline(sp, 30000);
    const health = await waitFor(() => apiHealth(), "health reachable after relaunch", 15000, 300);
    assertEqual(health.name, SERVER_NAME, "server name after upgrade");
    assertEqual(health.users, 1, "users after upgrade");
    const st = await tinvoke(sp, "host_status");
    assertEqual(st.running, true, "host_status.running after relaunch");
    assertEqual(st.info.port, 8787, "host_status.info.port");
    assertEqual(st.info.server_name, SERVER_NAME, "host_status.info.server_name");
    assertEqual(st.info.bind_addr, "127.0.0.1", "host_status.info.bind_addr");
    await waitCommitted(sp, MARK.server, 20000);
    await waitCommitted(sp, MARK.serverUploadMsg, 20000);
    assert((await sp.locator(".att-file-name", { hasText: "upgrade-proof.txt" }).count()) >= 1, "uploaded file card visible after relaunch");
    const settings = readJson(settingsFile(SERVER_DATA));
    assertEqual(settings.session.mode, "host", "session mode after relaunch");
    assertEqual(settings.session.token, serverSettingsBeforeUpgrade.session.token, "host token preserved across upgrade/relaunch");
    hostToken = settings.session.token;

    const { msgs } = await serverMessages(hostToken);
    const att = findAttachment(msgs, MARK.serverUploadMsg, "upgrade-proof.txt");
    assert((await downloadAttachment(att, hostToken)).equals(UPGRADE_CONTENT), "uploaded attachment still byte-exact after upgrade");
    await checkHostSidebar(sp, 1);
    await shot(sp, "server-after-upgrade");
    return "auto-started, resumed host session, history + upload intact";
  });

  await step("server: dashboard Stop server returns to Welcome continue card; 'Start your server' + owner password sign-in restores the host session with history", async () => {
    const dash = await openHostDashboard(sp);
    await dash.locator(".dash-status-actions > button.btn-danger", { hasText: "Stop server" }).click();
    await dash.locator(".dash-confirm").waitFor({ timeout: 5000 });
    await dash.locator(".dash-confirm button.btn-danger").click();
    await sp.locator(sel.welcomeInner).waitFor({ timeout: 20000 });
    await waitFor(async () => !(await tcpOpen(PORT)), "port 8787 closed after Stop server", 10000, 200);
    assertEqual(await sp.locator(sel.appShell).count(), 0, "app shell gone after stopping host");

    const cont = sp.locator(".host-continue");
    await cont.waitFor({ timeout: 8000 });
    assertEqual((await cont.locator(".host-continue-name").innerText()).trim(), SERVER_NAME, "continue card server name");
    assertEqual((await cont.locator(".host-continue-meta").innerText()).trim(), `${SERVER_NAME} is already configured on port 8787.`, "continue card meta");
    const startBtn = cont.locator("button.btn-primary");
    assertEqual((await startBtn.innerText()).trim(), "Start your server", "continue button label");
    const afterStop = readJson(settingsFile(SERVER_DATA));
    assert(afterStop.host?.configured === true, "host config stays persisted after stopping");
    assert(!afterStop.session, "host session cleared after stopping");
    await shot(sp, "server-welcome-continue");

    await startBtn.click();
    const signin = sp.locator(".inline-signin");
    await signin.waitFor({ timeout: 30000 });
    const signinText = (await signin.innerText()).replace(/\s+/g, " ");
    assert(signinText.includes("The owner account already exists. Enter its password to sign in and start the server."), "owner sign-in explanation");
    assertEqual(await signin.locator('input[autocomplete="username"]').inputValue(), OWNER.username, "owner username prefilled");
    await signin.locator('input[type="password"]').fill(OWNER.password);
    await shot(sp, "server-owner-signin");
    await signin.locator('button[type="submit"]').click();
    await sp.locator(sel.appShell).waitFor({ timeout: 30000 });
    await waitOnline(sp, 30000);
    assertEqual((await apiHealth()).name, SERVER_NAME, "health after owner sign-in");
    await waitCommitted(sp, MARK.server, 20000);
    await waitCommitted(sp, MARK.serverUploadMsg, 20000);
    const newSettings = await readSettingsWhen(SERVER_DATA, (s) => s.session?.mode === "host" && Boolean(s.session?.token), "new host session saved after sign-in");
    hostToken = newSettings.session.token;
    assertEqual(newSettings.host.ownerUsername, OWNER.username, "ownerUsername saved");
    await shot(sp, "server-running-again");
    return "stop -> continue card -> start -> owner sign-in -> main with history";
  });

  await step("server: recovery from an invalid saved host session — auto-start on relaunch lands on Welcome with the owner sign-in form (not a dead-end), sign-in restores hosting", async () => {
    const fin = await closeApp(serverApp);
    assertEqual(fin.forced, false, "server should close gracefully before token regression relaunch");
    assertEqual(fin.code, 0, "server exit code before token regression relaunch");
    await waitFor(async () => !(await tcpOpen(PORT)), "port 8787 closed before token regression relaunch", 10000, 200);

    const before = readJson(settingsFile(SERVER_DATA));
    assert(before.session?.mode === "host", "saved host session present before tampering");
    const invalidToken = "invalid-token-regression-check";
    const tampered = { ...before, session: { ...before.session, token: invalidToken } };
    writeJson(settingsFile(SERVER_DATA), tampered);

    serverApp = await launchApp(path.join(SERVER_DIR, "siow.exe"), "server-invalid-token");
    sp = serverApp.page;
    // init() auto-starts the backend, the saved token is rejected with 401, and the
    // welcome screen must offer the owner sign-in form instead of a disabled button.
    const signin = sp.locator(".inline-signin");
    try {
      await signin.waitFor({ timeout: 45000 });
    } catch (e) {
      throw new Error(`expected owner sign-in form after invalid host token (auto-start): ${e.message}; body: ${await bodyText(sp)}`);
    }
    assertEqual(await sp.locator(".host-continue > button.btn-primary").count(), 0, "disabled 'Start hosting' button must not replace the sign-in form");
    assert(sp.locator(".inline-signin").locator('input[autocomplete="username"]'), "username input present");
    assertEqual(await signin.locator('input[autocomplete="username"]').inputValue(), OWNER.username, "owner username prefilled on recovery form");
    const health = await waitFor(() => apiHealth(), "auto-started server reachable while awaiting owner sign-in", 15000, 300);
    assertEqual(health.name, SERVER_NAME, "health.name while awaiting owner sign-in");
    assertEqual((await tinvoke(sp, "host_status")).running, true, "host_status.running while awaiting owner sign-in");
    const stuckSettings = readJson(settingsFile(SERVER_DATA));
    assertEqual(stuckSettings.session.token, invalidToken, "settings still hold invalid token before sign-in");
    await shot(sp, "server-invalid-token-signin");

    await signin.locator('input[type="password"]').fill(OWNER.password);
    await signin.locator('button[type="submit"]').click();
    await sp.locator(sel.appShell).waitFor({ timeout: 30000 });
    await waitOnline(sp, 30000);
    await waitCommitted(sp, MARK.server, 20000);
    const fixed = await readSettingsWhen(
      SERVER_DATA,
      (s) => s.session?.mode === "host" && Boolean(s.session?.token) && s.session.token !== invalidToken,
      "valid host session saved after recovery sign-in"
    );
    hostToken = fixed.session.token;
    assertEqual(fixed.host.configured, true, "host config still present after recovery");
    const me = await httpJson("/api/me", { token: hostToken });
    assertEqual(me.status, 200, "new host token accepted by /api/me");
    stats.invalidTokenRecovery = { signedInWithoutRestart: true, tokenRotated: true };
    await shot(sp, "server-recovered");
    return "invalid token -> auto-start -> sign-in form -> owner sign-in -> app restored";
  });

  // ============================================================ CLIENT EDITION
  await step("client: silent install places only client files (no siow-server.exe), own shortcuts and uninstall key; server install stays intact", async () => {
    assert(!exists(CLIENT_DIR), "client install dir should not exist before install");
    const r = runInstaller(CLIENT_INSTALLER);
    stats.clientInstallMs = r.ms;
    assertEqual(r.status, 0, `client installer exit code (error=${r.error} stderr=${r.stderr})`);
    await waitFor(() => exists(path.join(CLIENT_DIR, "siow.exe")) && exists(path.join(CLIENT_DIR, "uninstall.exe")), "client files installed", 15000, 200);
    const layout = verifyClientLayout();
    // Server edition untouched and still hosting.
    verifyServerLayout();
    assert(exists(shortcutPaths("Siow Host").desktop), "server desktop shortcut still present");
    const health = await apiHealth();
    assertEqual(health?.name, SERVER_NAME, "server still reachable after client install");
    return { installMs: r.ms, files: layout.files.map((f) => `${f.path}${f.dir ? "/" : `(${f.size})`}`).join(", "), version: layout.registry.DisplayVersion };
  });

  // Fresh Client install: no baked-in server endpoint, no saved endpoint and no
  // endpoint override. The app must show the empty onboarding form and make no
  // automatic network request.
  await step("client: fresh install has no runtime endpoint override or baked-in server and shows empty onboarding with no automatic connection attempt", async () => {
    assert(!exists(path.join(CLIENT_DATA, "endpoint.txt")), "client: no endpoint.txt override before first launch");
    assert(!(process.env.SIOW_CLIENT_ENDPOINT ?? "").trim(), "SIOW_CLIENT_ENDPOINT must not be set for the fresh-onboarding check");
    clientApp = await launchApp(path.join(CLIENT_DIR, "siow.exe"), "client-fresh-onboarding");
    cp = clientApp.page;
    try {
      await cp.locator(".client-onboarding-card").waitFor({ timeout: 25000 });
    } catch (e) {
      throw new Error(`fresh client should show the empty onboarding form: ${e.message}; body: ${await bodyText(cp)}`);
    }
    assertEqual(await tinvoke(cp, "get_client_endpoint"), null, "no runtime endpoint prefill on a fresh install");
    assertEqual(await cp.locator('[data-testid="client-server-address"]').inputValue(), "", "address field is empty on a fresh install");
    assertEqual(await cp.locator(".client-conn-card").count(), 0, "no connection error card before the user chooses a server");
    assertEqual(await cp.locator(".connect-auth-card").count(), 0, "no sign-in form before a server is chosen");
    const text = await bodyText(cp);
    for (const needle of ["127.0.0.1", "http://", "Host dashboard", "Join a friend"]) {
      assert(!text.includes(needle), `fresh client onboarding must not expose "${needle}"`);
    }
    const logPath = path.join(CLIENT_DATA, "client.log");
    await sleep(1500);
    if (exists(logPath)) {
      assert(!/auto-connect: attempt/.test(fs.readFileSync(logPath, "utf8")), "fresh client must not attempt automatic connections without a saved server");
    }
    const freshSettings = readJson(settingsFile(CLIENT_DATA));
    assert(!freshSettings?.lastClient && !freshSettings?.session, "fresh client must not persist a server choice before the user checks one");
    await shot(cp, "client-fresh-onboarding");
    await closeApp(clientApp);
    clientApp = null;
    return "empty onboarding; no runtime prefill; zero automatic connection attempts";
  });

  // Seed language so UI selectors are stable (the app itself writes this file
  // when the user switches language; default for a brand-new client is Persian).
  // Seed the optional runtime endpoint prefill (endpoint.txt). It is only shown
  // in the first-run address form and is never auto-contacted.
  writeJson(settingsFile(CLIENT_DATA), { language: "en" });
  writeInternalEndpoint(BASE);

  await step("client: SIOW_CLIENT_ENDPOINT environment override takes precedence over endpoint.txt and is shown only as an editable first-run prefill", async () => {
    clientApp = await launchApp(path.join(CLIENT_DIR, "siow.exe"), "client-env-override", {
      SIOW_CLIENT_ENDPOINT: "http://127.0.0.1:1",
    });
    cp = clientApp.page;
    await cp.locator(".client-onboarding-card").waitFor({ timeout: 25000 });
    assertEqual(await tinvoke(cp, "get_client_endpoint"), "http://127.0.0.1:1", "environment override beats endpoint.txt and is normalized");
    assertEqual(await cp.locator('[data-testid="client-server-address"]').inputValue(), "http://127.0.0.1:1", "override prefilled in the onboarding address field");
    const text = await bodyText(cp);
    assert(text.includes("suggested by this build"), `prefill note should be visible; body: ${text}`);
    assertEqual(await cp.locator(".client-conn-card").count(), 0, "prefill must not be auto-contacted on launch");
    await sleep(1000);
    const settings = readJson(settingsFile(CLIENT_DATA));
    assert(!settings?.lastClient && !settings?.session, "unconfirmed prefill must not be persisted as a saved server");
    await closeApp(clientApp);
    clientApp = null;
    return "SIOW_CLIENT_ENDPOINT wins over endpoint.txt; prefill only, no auto-contact";
  });

  clientApp = await launchApp(path.join(CLIENT_DIR, "siow.exe"), "client");
  cp = clientApp.page;

  await step("client: endpoint.txt prefills onboarding without connecting; Check server connects, shows auth screen + server chip, no host UI strings, host Tauri commands are not registered", async () => {
    await cp.locator(".client-onboarding-card").waitFor({ timeout: 25000 });
    assertEqual(await cp.locator('[data-testid="client-server-address"]').inputValue(), BASE, "endpoint.txt prefilled into address field");
    assert((await bodyText(cp)).includes("suggested by this build"), "prefill note visible");
    assertEqual(await cp.locator(".client-conn-card").count(), 0, "prefill is not auto-contacted");
    const logPath = path.join(CLIENT_DATA, "client.log");
    await sleep(800);
    if (exists(logPath)) {
      assert(!/auto-connect: attempt/.test(fs.readFileSync(logPath, "utf8")), "no auto-connect attempts before the user checks the prefilled address");
    }

    await cp.locator('[data-testid="client-check-server"]').click();
    await waitFor(
      async () => {
        if ((await cp.locator(".client-server-chip").count()) === 0) return false;
        const chip = ((await cp.locator(".client-server-chip").innerText()) ?? "").replace(/\s+/g, " ");
        return chip.includes(`Connected to ${SERVER_NAME}`) && chip.includes("1/5");
      },
      "client check-server ready chip",
      20000,
      200
    );
    await cp.locator(".connect-auth-card form.auth-form").waitFor({ timeout: 10000 });
    const info = await tinvoke(cp, "get_app_info");
    stats.clientAppInfo = info;
    assertEqual(info.version, "1.0.0", "client app version");
    assertEqual(path.resolve(info.dataDir).toLowerCase(), path.resolve(CLIENT_DATA).toLowerCase(), "client dataDir");
    assertEqual(info.serverDir, "", "client edition has no server data dir");
    assertEqual(info.settingsPath.toLowerCase(), path.join(CLIENT_DATA, "settings.json").toLowerCase(), "client settingsPath");
    assertEqual(await cp.evaluate(() => document.documentElement.lang), "en", "html lang");
    assertEqual(await cp.evaluate(() => document.documentElement.dir), "ltr", "html dir");
    // Internal endpoint command returns the normalized prefill; the user's
    // confirmed check persists the chosen endpoint in settings.
    assertEqual(await tinvoke(cp, "get_client_endpoint"), BASE, "internal endpoint config read by client");
    assertEqual(((await cp.locator('[data-testid="client-active-endpoint"]').innerText()) ?? "").trim(), BASE, "ready auth shows the active endpoint");
    const persisted = await readSettingsWhen(CLIENT_DATA, (s) => s.lastClient?.baseUrl === BASE, "checked endpoint persisted in settings");
    assert(!persisted.session, "checking a server alone must not create a session");
    assertEqual(await cp.locator(sel.welcomeInner).count(), 0, "client edition skips the welcome mode cards");
    assertEqual(await cp.locator(".connect-inner").count(), 0, "client edition skips the manual connect screen");
    assertEqual(await cp.locator(".client-conn-card").count(), 0, "no connection error card while server is reachable");
    assertEqual(await cp.locator(".client-auth-inner input").count(), 2, "only username/password inputs before login");
    assertEqual(await cp.locator(".connect-auth-card .tabs .tab").count(), 2, "login + invite registration tabs");
    const text = await bodyText(cp);
    for (const needle of ["Join a friend", "Connect to a server"]) {
      assert(!text.includes(needle), `client auth UI must NOT expose "${needle}"`);
    }
    for (const forbidden of ["Host a server", "Set up my server", "Start your server", "Host dashboard", "Set up your private server", "Hosting"]) {
      assert(!text.includes(forbidden), `client auth UI must NOT include "${forbidden}"`);
    }

    const rejected = {};
    for (const [cmd, args] of HOST_COMMANDS) {
      const res = await tryInvoke(cp, cmd, args);
      assertEqual(res.ok, false, `client must reject command ${cmd}`);
      assert(/not found/i.test(res.error), `client command ${cmd} should fail as not found, got: ${res.error}`);
      rejected[cmd] = res.error;
    }
    stats.clientRejectedCommands = rejected;
    await shot(cp, "client-auth-ready");
    return `prefill checked by user -> persisted and connected; ${HOST_COMMANDS.length} host commands rejected: ${Object.values(rejected)[0]}`;
  });

  await step("client: unreachable saved endpoint shows the minimal error card with endpoint, Retry + Change server, automatic retries logged locally; restoring the saved endpoint auto-connects again", async () => {
    // Close gracefully and seed an unreachable saved endpoint (saved choice wins over endpoint.txt).
    await closeApp(clientApp);
    rmrf(path.join(CLIENT_DATA, "client.log"));
    writeJson(settingsFile(CLIENT_DATA), {
      language: "en",
      lastClient: { baseUrl: "http://127.0.0.1:1", serverName: "Unreachable", userName: "sara", displayName: "Sara Friend" },
    });
    clientApp = await launchApp(path.join(CLIENT_DIR, "siow.exe"), "client-unreachable");
    cp = clientApp.page;
    await cp.locator(".client-auth-inner").waitFor({ timeout: 25000 });
    await cp.locator(".client-conn-card.is-error").waitFor({ timeout: 20000 });
    assertEqual(((await cp.locator(".client-conn-title").innerText()) ?? "").trim(), "Can't connect right now", "unreachable title");
    const text = await bodyText(cp);
    assert(text.includes("keeps trying automatically"), "auto-retry copy visible on unreachable card");
    assertEqual(((await cp.locator('[data-testid="client-unreachable-endpoint"]').innerText()) ?? "").trim(), "http://127.0.0.1:1", "unreachable card shows the saved endpoint");
    assertEqual(await cp.locator(".client-auth-inner input").count(), 0, "no address/networking input on unreachable screen");
    assertEqual(await cp.locator(".client-conn-card .btn").count(), 2, "Retry and Change server buttons present");
    const btnLabels = (await cp.locator(".client-conn-card .btn").allInnerTexts()).map((t) => t.trim());
    assert(btnLabels.includes("Retry") && btnLabels.includes("Change server"), `unreachable card actions: ${JSON.stringify(btnLabels)}`);
    const endpoint = await tinvoke(cp, "get_client_endpoint");
    assertEqual(endpoint, BASE, "internal endpoint prefill still normalized; saved endpoint still takes precedence");
    // Automatic backoff retries happen without input; details go only to the local client.log.
    const logPath = path.join(CLIENT_DATA, "client.log");
    await waitFor(
      () => {
        if (!exists(logPath)) return false;
        const content = fs.readFileSync(logPath, "utf8");
        return /attempt 1 failed/.test(content) && /attempt 2 failed/.test(content);
      },
      "local client.log records automatic retry attempts",
      12000,
      250
    );
    await shot(cp, "client-unreachable");

    // Restore the saved endpoint and relaunch: automatic connection returns to auth.
    await closeApp(clientApp);
    writeInternalEndpoint(BASE);
    writeJson(settingsFile(CLIENT_DATA), {
      language: "en",
      lastClient: { baseUrl: BASE, serverName: SERVER_NAME, userName: "sara", displayName: "Sara Friend" },
    });
    clientApp = await launchApp(path.join(CLIENT_DIR, "siow.exe"), "client-restored");
    cp = clientApp.page;
    await cp.locator(".client-auth-inner").waitFor({ timeout: 25000 });
    await waitFor(
      async () => {
        if ((await cp.locator(".client-server-chip").count()) === 0) return false;
        const chip = ((await cp.locator(".client-server-chip").innerText()) ?? "").replace(/\s+/g, " ");
        return chip.includes(`Connected to ${SERVER_NAME}`) && chip.includes("1/5");
      },
      "client auto-connects after restoring the saved endpoint",
      20000,
      200
    );
    await cp.locator(".connect-auth-card form.auth-form").waitFor({ timeout: 10000 });
    assertEqual(await cp.locator(".client-conn-card").count(), 0, "error card gone after saved endpoint restored");
    assertEqual(((await cp.locator('[data-testid="client-active-endpoint"]').innerText()) ?? "").trim(), BASE, "ready auth shows the restored saved endpoint");
    await shot(cp, "client-restored-auth");
    return "unreachable card with saved endpoint + Retry/Change server + automatic retries logged locally; restored saved endpoint auto-connected";
  });

  await step("client: register with the invitation code as Sara Friend; invite is consumed; member count 2/5; live ping numeric; no host controls in the client UI", async () => {
    await cp.locator(".connect-auth-card form.auth-form").waitFor({ timeout: 10000 });
    await cp.locator(".connect-auth-card .tabs .tab", { hasText: "Register with invite" }).click();
    await cp.locator('input[placeholder="Invitation link or 8-character code"]').fill(clientInvite);
    await field(cp, "Display name").fill(SARA.display);
    await field(cp, "Username").fill(SARA.username);
    await field(cp, "Password").fill(SARA.password);
    const submit = cp.locator('.connect-auth-card button[type="submit"]');
    assert((await submit.innerText()).includes("Create account & connect"), "register submit label");
    await shot(cp, "client-register-filled");
    await submit.click();
    try {
      await cp.locator(sel.appShell).waitFor({ timeout: 45000 });
    } catch (e) {
      const err = await cp.locator(".form-error").allInnerTexts().catch(() => []);
      throw new Error(`client registration did not enter the app: ${e.message}; errors: ${JSON.stringify(err)}; body: ${await bodyText(cp)}`);
    }
    await waitOnline(cp, 30000);

    await checkClientSidebar(cp, "Sara Friend", "@sara", 2);
    await checkHostSidebar(sp, 2);
    // Live ping pill near the voice controls: numeric RTT over the authenticated
    // WebSocket heartbeat, never an address.
    await waitFor(
      async () => /^\d+\s*ms$/.test(((await cp.locator(".conn-pill-ping").innerText()) ?? "").trim()),
      "installed client shows numeric live ping",
      12000,
      200
    );
    assertEqual(((await cp.locator(".conn-pill-status").innerText()) ?? "").trim(), "Connected", "installed client ping pill connected");
    const pingText = ((await cp.locator(".conn-pill-ping").innerText()) ?? "").trim();
    stats.clientPing = pingText;
    const mainText = await bodyText(cp);
    for (const needle of [ADDRESS, "127.0.0.1", "http://", "https://", "Server address"]) {
      assert(!mainText.includes(needle), `client main UI must NOT expose "${needle}"`);
    }
    await waitFor(async () => {
      const names = await memberNames(sp);
      return names.includes("Reza Owner") && names.includes("Sara Friend");
    }, "host sees both members online", 15000, 250);
    await waitFor(async () => {
      const names = await memberNames(cp);
      return names.includes("Reza Owner") && names.includes("Sara Friend");
    }, "client sees both members online", 15000, 250);

    const health = await apiHealth();
    assertEqual(health.users, 2, "health users after registration");
    const settings = await readSettingsWhen(CLIENT_DATA, (s) => s.session?.mode === "client" && Boolean(s.session?.token), "client settings saved with session");
    clientToken = settings.session.token;
    assertEqual(settings.session.baseUrl, BASE, "client session baseUrl");
    assertEqual(settings.session.serverName, SERVER_NAME, "client session serverName");
    assertEqual(settings.session.user.username, SARA.username, "client session username");
    assertEqual(settings.lastClient.displayName, SARA.display, "lastClient displayName");
    assertEqual(settings.lastClient.baseUrl, BASE, "lastClient baseUrl");
    const invites = await tinvoke(sp, "host_list_invites");
    const inviteCodes = invites.map((i) => i.code);
    assert(!inviteCodes.includes(clientInvite), "used invitation code must be consumed after registration");
    assertEqual(
      JSON.stringify(inviteCodes.slice().sort()),
      JSON.stringify((stats.invites?.baseline ?? []).slice().sort()),
      "only the pre-existing unused invitation code(s) remain after registration"
    );
    await shot(cp, "client-main");
    await shot(sp, "server-sees-client");
    return pingText ? `registered as Sara Friend, 2/5 online both sides, invite consumed, ping ${pingText}` : "registered as Sara Friend, 2/5 online both sides, invite consumed";
  });

  await step("client <-> server: real-time chat both directions, member lists, and client file upload visible/downloadable byte-exact", async () => {
    await sendChat(sp, MARK.hostReply);
    await waitCommitted(sp, MARK.hostReply, 15000);
    await waitCommitted(cp, MARK.hostReply, 15000);

    await sendChat(cp, MARK.clientHello);
    await waitCommitted(cp, MARK.clientHello, 15000);
    await waitCommitted(sp, MARK.clientHello, 15000);

    await uploadAndSend(cp, CLIENT_FILE, MARK.clientUploadMsg);
    await waitFor(async () => (await sp.locator(".att-file-name", { hasText: "client-proof.txt" }).count()) > 0, "host sees client attachment card in real time", 15000, 250);
    await waitCommitted(sp, MARK.clientUploadMsg, 15000);

    const { msgs } = await serverMessages(hostToken);
    const att = findAttachment(msgs, MARK.clientUploadMsg, "client-proof.txt");
    assertEqual(att.size, CLIENT_CONTENT.length, "client upload size");
    const bytes = await downloadAttachment(att, clientToken);
    assert(bytes.equals(CLIENT_CONTENT), "downloaded client upload must equal original bytes");
    const namesHost = (await memberNames(sp)).sort();
    const namesClient = (await memberNames(cp)).sort();
    assertEqual(JSON.stringify(namesHost), JSON.stringify(["Reza Owner", "Sara Friend"]), "host online members");
    assertEqual(JSON.stringify(namesClient), JSON.stringify(["Reza Owner", "Sara Friend"]), "client online members");
    stats.clientUpload = { attachmentId: att.id, filename: att.filename, size: att.size };
    await shot(sp, "server-chat-with-client");
    await shot(cp, "client-chat-with-server");
    return "two-way messages + client upload delivered in real time and byte-exact";
  });

  await step("client: graceful close; silent upgrade keeps settings; relaunch resumes the saved client session with history", async () => {
    const fin = await closeApp(clientApp);
    assertEqual(fin.forced, false, "client app should close gracefully");
    assertEqual(fin.code, 0, "client app exit code on graceful close");
    // Server keeps serving while the client is closed.
    assertEqual((await apiHealth()).users, 2, "server still up with 2 members while client closed");
    await sleep(300);
    clientSettingsBeforeUpgrade = readJson(settingsFile(CLIENT_DATA));

    const r = runInstaller(CLIENT_INSTALLER);
    stats.clientUpgradeMs = r.ms;
    assertEqual(r.status, 0, `client upgrade installer exit code (error=${r.error} stderr=${r.stderr})`);
    await waitFor(() => exists(path.join(CLIENT_DIR, "siow.exe")) && exists(path.join(CLIENT_DIR, "uninstall.exe")), "client files after upgrade", 15000, 200);
    verifyClientLayout();
    assertEqual(JSON.stringify(readJson(settingsFile(CLIENT_DATA))), JSON.stringify(clientSettingsBeforeUpgrade), "client settings.json unchanged by upgrade install");
    assertEqual((await apiHealth()).name, SERVER_NAME, "server still reachable after client upgrade install");

    clientApp = await launchApp(path.join(CLIENT_DIR, "siow.exe"), "client-after-upgrade");
    cp = clientApp.page;
    try {
      await cp.locator(sel.appShell).waitFor({ timeout: 45000 });
    } catch (e) {
      throw new Error(`expected client session auto-resume after relaunch: ${e.message}; body: ${await bodyText(cp)}`);
    }
    await waitOnline(cp, 30000);
    await waitFor(
      async () => /^\d+\s*ms$/.test(((await cp.locator(".conn-pill-ping").innerText()) ?? "").trim()),
      "installed client ping after upgrade relaunch",
      12000,
      200
    );
    await checkClientSidebar(cp, "Sara Friend", "@sara", 2);
    await waitCommitted(cp, MARK.hostReply, 20000);
    await waitCommitted(cp, MARK.clientHello, 20000);
    await waitCommitted(cp, MARK.clientUploadMsg, 20000);
    assert((await cp.locator(".att-file-name", { hasText: "client-proof.txt" }).count()) >= 1, "client upload card visible after relaunch");
    const names = await memberNames(cp);
    assert(names.includes("Reza Owner") && names.includes("Sara Friend"), `both members online after client upgrade: ${names}`);
    const settings = readJson(settingsFile(CLIENT_DATA));
    assertEqual(settings.session.token, clientSettingsBeforeUpgrade.session.token, "client token preserved across upgrade");
    assertEqual(settings.lastClient.baseUrl, BASE, "lastClient preserved");
    await shot(cp, "client-after-upgrade");
    return `client upgrade install ${r.ms} ms; auto-resumed with history`;
  });

  await step("client: post-upgrade message reaches the still-running server app", async () => {
    await sendChat(cp, MARK.clientAfterUpgrade);
    await waitCommitted(cp, MARK.clientAfterUpgrade, 15000);
    await waitCommitted(sp, MARK.clientAfterUpgrade, 15000);
    await shot(sp, "server-after-client-upgrade");
    return "message delivered";
  });

  await step("client: uninstall removes client program, shortcuts and registry key; client app data retained; server install and running server untouched", async () => {
    const fin = await closeApp(clientApp);
    assertEqual(fin.forced, false, "client should close gracefully before uninstall");
    assertEqual(fin.code, 0, "client exit code before uninstall");
    const u = await uninstallEdition("Siow Client");
    stats.clientUninstall = u;

    assert(!exists(CLIENT_DIR), "client install dir removed");
    assert(!exists(shortcutPaths("Siow Client").desktop), "client desktop shortcut removed");
    assert(!exists(shortcutPaths("Siow Client").startMenuDir), "client start menu folder removed");
    assertEqual(uninstallInfo("Siow Client"), null, "client uninstall key removed");

    const keptSettings = readJson(settingsFile(CLIENT_DATA));
    assert(keptSettings && keptSettings.session?.mode === "client" && keptSettings.session?.token, "client settings.json with session retained after uninstall");
    assert(keptSettings.lastClient?.serverName === SERVER_NAME, "client lastClient retained");
    stats.clientDataRetainedAfterUninstall = snapshotDir(CLIENT_DATA).map((f) => f.path);

    // Server edition still installed, running and reachable.
    verifyServerLayout();
    assert(exists(shortcutPaths("Siow Host").desktop) && exists(shortcutPaths("Siow Host").startMenu), "server shortcuts intact");
    const health = await apiHealth();
    assertEqual(health?.name, SERVER_NAME, "server still reachable after client uninstall");
    assertEqual(health.users, 2, "server still has both registered accounts");
    await sp.locator(sel.appShell).waitFor({ timeout: 5000 });
    await waitCommitted(sp, MARK.clientAfterUpgrade, 10000);
    await shot(sp, "server-after-client-uninstall");
    return { uninstallMs: u.ms, clientDataRetained: stats.clientDataRetainedAfterUninstall.join(", ") };
  });

  // ============================================================ HOST UNINSTALL
  await step("server: graceful close; uninstall removes server program, shortcuts and registry key while keeping server data (settings, database, uploads)", async () => {
    const fin = await closeApp(serverApp);
    assertEqual(fin.forced, false, "server should close gracefully before uninstall");
    assertEqual(fin.code, 0, "server exit code before uninstall");
    await waitFor(async () => !(await tcpOpen(PORT)), "port 8787 closed before uninstall", 10000, 200);
    await sleep(300);
    const dataBefore = snapshotDir(SERVER_DATA);
    assert(dataBefore.some((f) => f.path === "server/siow.db"), "server DB present before uninstall");
    const u = await uninstallEdition("Siow Host");
    stats.serverUninstall = u;

    assert(!exists(SERVER_DIR), "server install dir removed");
    assert(!exists(shortcutPaths("Siow Host").desktop), "server desktop shortcut removed");
    assert(!exists(shortcutPaths("Siow Host").startMenuDir), "server start menu folder removed");
    assertEqual(uninstallInfo("Siow Host"), null, "server uninstall key removed");

    const dataAfter = snapshotDir(SERVER_DATA);
    assertEqual(JSON.stringify(dataAfter), JSON.stringify(dataBefore), "server app data must be fully preserved by uninstall");
    const settings = readJson(settingsFile(SERVER_DATA));
    assert(settings.host?.configured === true && settings.session?.mode === "host", "server settings retained after uninstall");
    assertEqual(settings.host.serverName, SERVER_NAME, "serverName retained after uninstall");
    assert(readJson(settingsFile(CLIENT_DATA))?.session?.mode === "client", "client settings still retained");
    stats.serverDataRetainedAfterUninstall = dataAfter.map((f) => (f.dir ? `${f.path}/` : `${f.path} (${f.size} B)`));
    return { uninstallMs: u.ms, retained: stats.serverDataRetainedAfterUninstall.join(", ") };
  });

  await step("cleanup: remove test-generated app data and verify no Siow installs, shortcuts, registry keys, processes or listeners remain", async () => {
    killStraySiow();
    await sleep(1000);
    const removed = [];
    for (const p of [SERVER_DATA, CLIENT_DATA, SERVER_WEBVIEW, CLIENT_WEBVIEW]) {
      await waitFor(
        () => {
          rmrf(p);
          return !exists(p);
        },
        `test data dir removed: ${p}`,
        30000,
        400
      );
      removed.push(p);
    }
    for (const label of ["Siow Host", "Siow Client"]) {
      rmrf(path.join(LOCAL, label));
    }
    await sleep(400);
    assert(!exists(SERVER_DIR) && !exists(CLIENT_DIR), "no Siow install directories");
    assert(!exists(shortcutPaths("Siow Host").desktop) && !exists(shortcutPaths("Siow Client").desktop), "no Siow desktop shortcuts");
    assert(!exists(shortcutPaths("Siow Host").startMenuDir) && !exists(shortcutPaths("Siow Client").startMenuDir), "no Siow start menu folders");
    assert(uninstallInfo("Siow Host") === null && uninstallInfo("Siow Client") === null, "no Siow uninstall keys");
    assert(!exists(SERVER_DATA) && !exists(CLIENT_DATA), "test app data cleaned");
    assert(!(await tcpOpen(PORT)), "port 8787 free");
    const procs = ps("Get-Process -Name siow -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id").out;
    assertEqual(procs, "", "no siow processes remain");
    stats.cleanup = { removed };
    return `removed ${removed.length} test data dirs; machine clean`;
  });
}

// ============================================================================

const finish = (ok, extra = {}) => {
  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    ok,
    ...extra,
    stats,
    results,
  };
  fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
};

main()
  .then(async () => {
    finish(true);
    log(`ALL ${results.length} STEPS PASSED`);
    process.exit(0);
  })
  .catch(async (e) => {
    log(`E2E FAILED: ${e.stack || e.message}`);
    // Screenshots + DOM snippets for every app that is still open.
    for (const app of openApps) {
      if (!app.page || !app.browser) continue;
      try {
        const tag = app.label.replace(/[^a-z0-9-]/gi, "-");
        const file = path.join(ART, `FAIL-${tag}.png`);
        await Promise.race([app.page.screenshot({ path: file }), sleep(5000)]);
        const text = await Promise.race([bodyText(app.page), sleep(3000)]);
        log(`FAIL state ${app.label} (exited=${app.exited}): ${text}`);
        if (app.logs.length) log(`FAIL console ${app.label}: ${app.logs.slice(-12).join(" | ")}`);
      } catch {
        // ignore
      }
    }
    finish(false, { failedStep: results.find((r) => !r.ok)?.name ?? null, error: String(e.stack || e.message) });
    for (const app of openApps) {
      try {
        if (!app.exited) {
          spawnSync("taskkill", ["/PID", String(app.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        }
      } catch {
        // ignore
      }
    }
    process.exit(1);
  });
