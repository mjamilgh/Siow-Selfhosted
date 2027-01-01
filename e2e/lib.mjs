// Shared helpers for Siow browser tests (Playwright + headless Rust server).
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SERVER_EXE = path.join(ROOT, "src-tauri", "target", "debug", "siow-server.exe");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function assert(cond, message) {
  if (!cond) throw new Error("ASSERTION FAILED: " + message);
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`ASSERTION FAILED: ${message}\n  actual:   ${JSON.stringify(actual)}\n  expected: ${JSON.stringify(expected)}`);
  }
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".json": "application/json",
  ".wasm": "application/wasm",
};

/** Serves the built frontend (`dist/`) with SPA fallback. */
export function startStaticServer(distDir = path.join(ROOT, "dist"), port = 0) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        let pathname = decodeURIComponent(url.pathname);
        if (pathname === "/") pathname = "/index.html";
        let filePath = path.join(distDir, path.normalize(pathname).replace(/^([/\\])+/, ""));
        if (!filePath.startsWith(distDir)) {
          res.writeHead(403);
          res.end();
          return;
        }
        if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
          filePath = path.join(distDir, "index.html");
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "no-store" });
        fs.createReadStream(filePath).pipe(res);
      } catch (e) {
        res.writeHead(500);
        res.end(String(e));
      }
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

export function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Starts the headless Rust server and waits for its SIOW_READY line. */
export async function startHeadlessServer(opts) {
  const {
    dataDir,
    port,
    ownerUser = "owner",
    ownerPass = "OwnerPass!123",
    ownerDisplay = "Server Owner",
    name = "Siow Test Server",
    maxUploadMb = 5,
    exe = SERVER_EXE,
    extraArgs = [],
  } = opts;
  const args = [
    "--data-dir", dataDir,
    "--port", String(port),
    "--bind", "127.0.0.1",
    "--name", name,
    "--max-upload-mb", String(maxUploadMb),
    ...extraArgs,
  ];
  if (ownerUser && ownerPass) args.push("--owner-user", ownerUser, "--owner-pass", ownerPass, "--owner-display", ownerDisplay);
  const proc = spawn(exe, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let resolveReady, rejectReady;
  const ready = new Promise((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  let info = null;
  proc.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
    let idx;
    while ((idx = stdout.indexOf("\n")) >= 0) {
      const line = stdout.slice(0, idx).replace(/\r$/, "");
      stdout = stdout.slice(idx + 1);
      if (line.startsWith("SIOW_READY ") && !info) {
        info = JSON.parse(line.slice("SIOW_READY ".length));
        resolveReady(info);
      }
    }
  });
  proc.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  proc.on("exit", (code) => {
    if (!info) rejectReady(new Error(`siow-server exited early (code ${code}): ${stderr}`));
  });
  const timer = setTimeout(() => rejectReady(new Error(`siow-server did not become ready: ${stderr}`)), 15000);
  try {
    await ready;
  } finally {
    clearTimeout(timer);
  }
  return {
    proc,
    info,
    stderr: () => stderr,
    async stop() {
      if (proc.exitCode !== null) return;
      const exited = new Promise((r) => proc.once("exit", r));
      proc.kill();
      await Promise.race([exited, sleep(4000)]);
    },
  };
}

/** Resolves the Chromium/Chrome binary used for the tests. */
export function findBrowser() {
  const envPath = process.env.SIOW_TEST_BROWSER;
  const candidates = [
    envPath,
    path.join(process.env.LOCALAPPDATA ?? "", "ms-playwright", "chromium-1255", "chrome-win64", "chrome.exe"),
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("No Chromium/Chrome executable found for E2E tests");
}

export async function launchBrowser({ headless = true, extraArgs = [] } = {}) {
  const executablePath = findBrowser();
  return chromium.launch({
    executablePath,
    headless,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      "--autoplay-policy=no-user-gesture-required",
      "--disable-features=WebRtcHideLocalIpsWithMdns",
      ...extraArgs,
    ],
  });
}

/** Creates a page with console + pageerror + failed-request logging. */
export async function newLoggedPage(context, label, logs) {
  const page = await context.newPage();
  page.on("console", (msg) => {
    const text = `[${label}] console.${msg.type()}: ${msg.text()}`;
    logs.push(text);
    if (process.env.SIOW_E2E_VERBOSE && (msg.type() === "error" || msg.type() === "warning")) console.log(text);
  });
  page.on("pageerror", (err) => {
    logs.push(`[${label}] PAGEERROR: ${err.stack || err.message}`);
    console.log(`[${label}] PAGEERROR: ${err.message}`);
  });
  page.on("requestfailed", (req) => {
    const f = req.failure();
    const line = `[${label}] requestfailed: ${req.method()} ${req.url()} -> ${f ? f.errorText : "?"}`;
    logs.push(line);
    if (process.env.SIOW_E2E_VERBOSE) console.log(line);
  });
  return page;
}

/** Switches the UI to English (default is Persian/RTL). */
export async function switchToEnglish(page) {
  const btn = page.locator(".lang-toggle button", { hasText: "English" });
  if (await btn.count()) await btn.first().click();
}

export async function apiJson(baseUrl, pathname, { method = "GET", token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(baseUrl + pathname, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // ignore
  }
  return { status: res.status, json, text };
}

export async function apiLogin(baseUrl, username, password) {
  const res = await apiJson(baseUrl, "/api/auth/login", { method: "POST", body: { username, password } });
  if (res.status !== 200) throw new Error(`login failed for ${username}: ${res.status} ${res.text}`);
  return res.json;
}

export async function apiCreateInvite(baseUrl, token) {
  const res = await apiJson(baseUrl, "/api/invites", { method: "POST", token });
  if (res.status !== 200 && res.status !== 201) throw new Error(`create invite failed: ${res.status} ${res.text}`);
  return res.json;
}

/** Polls until `fn` returns truthy or throws with `message`. */
export async function waitFor(fn, message, timeout = 15000, interval = 100) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(interval);
  }
  throw new Error(`TIMEOUT after ${timeout}ms: ${message}${lastErr ? ` (last error: ${lastErr.message})` : ""}`);
}

/** Clicks the logout / sign-out button in the sidebar and confirms. */
export async function signOutUi(page) {
  await page.locator('button[aria-label="Sign out"]').click();
  await page.locator(".signout-pop button.btn-danger, .signout-pop .btn-danger").last().click();
}
