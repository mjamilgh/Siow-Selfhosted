#!/usr/bin/env node
// Focused Emoji & GIF Center browser E2E:
//   - real built host frontend (dist/) + real headless Rust server
//     (examples/emoji_gif_test_server.exe) + headless Chromium
//   - synthetic local GIF provider (no public network, credentials stay server-side)
//   - 18 sequential steps split across e2e/emoji_gif/part_*.mjs
//   - artifacts (screenshots, JSON report, summary, console log) in
//     e2e/artifacts/emoji-gif/
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import {
  ROOT,
  assert,
  assertEqual,
  startStaticServer,
  makeTempDir,
  startHeadlessServer,
  launchBrowser,
  apiLogin,
} from "./lib.mjs";
import {
  ART,
  TEST_SERVER_EXE,
  apiChannels,
  apiRegister,
  apiStorage,
  newTrackedPage,
  loginViaUi,
} from "./emoji_gif/helpers.mjs";
import { startMockGifProvider } from "./emoji_gif/fixtures.mjs";
import { runAdminSteps } from "./emoji_gif/part_admin.mjs";
import { runEmojiSteps } from "./emoji_gif/part_emoji.mjs";
import { runReactionsSteps } from "./emoji_gif/part_reactions.mjs";
import { runGifSteps } from "./emoji_gif/part_gif.mjs";
import { runMiscSteps } from "./emoji_gif/part_misc.mjs";

const startedAt = Date.now();
const results = [];
const shots = [];
const logs = [];
const tracker = { requests: [], wsUrls: [], ws: [] };
const mock = { log: [] };

let web = null;
let dataDir = null;
let server = null;
let browser = null;
let mockProvider = null;
let setupError = null;

const ctx = {
  base: "",
  webUrl: "",
  dataDir: "",
  server: null,
  mock: null,
  browser: null,
  tracker,
  logs,
  extraContexts: [],
  ids: {},
  buffers: {},
  msgs: {},
  sizes: {},
  ownerCreds: { username: "owner", password: "OwnerPass!123" },
  users: {},
};

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function shot(page, name) {
  try {
    fs.mkdirSync(ART, { recursive: true });
    const file = path.join(ART, `${name}.png`);
    await page.screenshot({ path: file });
    shots.push(`${name}.png`);
    console.log(`        shot: ${name}.png`);
    return file;
  } catch (e) {
    console.log(`        shot failed (${name}): ${e.message}`);
    return null;
  }
}
ctx.shot = shot;

async function step(id, name, fn) {
  const t0 = Date.now();
  console.log(`\n[step ${String(id).padStart(2, "0")}] ${name}`);
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    results.push({ id, name, ok: true, ms, detail: typeof detail === "string" ? detail : detail ?? null });
    console.log(`  PASS  step ${id} (${ms} ms)${detail ? ` — ${detail}` : ""}`);
    return detail;
  } catch (e) {
    const ms = Date.now() - t0;
    const errText = e && e.stack ? e.stack : String(e);
    results.push({ id, name, ok: false, ms, error: errText });
    console.log(`  FAIL  step ${id} (${ms} ms)\n        ${String(e && e.message ? e.message : e).split("\n").join("\n        ")}`);
    for (const [label, u] of Object.entries(ctx.users)) {
      const pg = u && u.page;
      if (pg && !pg.isClosed()) {
        try {
          await shot(pg, `error-step-${id}-${label}`);
        } catch {
          // best-effort failure screenshot
        }
      }
    }
    throw e;
  }
}

function computeLeaks() {
  const leaks = [];
  const mockPort = mockProvider ? String(mockProvider.port) : null;
  for (const r of tracker.requests) {
    if (typeof r.url === "string" && r.url.includes("test-gif-key")) {
      leaks.push(`browser request URL contains raw GIF key: ${r.url}`);
    }
    if (typeof r.url === "string" && /[?&]api_key=/.test(r.url)) {
      leaks.push(`browser request URL carries api_key: ${r.url}`);
    }
    try {
      const u = new URL(r.url);
      if (mockPort && u.hostname === "127.0.0.1" && u.port === mockPort && !u.pathname.startsWith("/media/")) {
        leaks.push(`browser requested non-media mock-provider path: ${u.pathname}`);
      }
    } catch {
      // ignore non-URL entries
    }
  }
  for (const f of tracker.ws) {
    if (typeof f.payload === "string" && (f.payload.includes("test-gif-key") || f.payload.includes("api_key"))) {
      leaks.push(`WebSocket frame leaked GIF provider credentials (${f.label}/${f.dir})`);
    }
  }
  if (mockProvider) {
    try {
      if (JSON.stringify(mockProvider.log).includes("test-gif-key")) {
        leaks.push("mock provider log contains the raw GIF key");
      }
    } catch {
      // ignore
    }
  }
  return leaks;
}

function writeReports(leaks, fatal) {
  const durationMs = Date.now() - startedAt;
  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  const ok = failed === 0 && !fatal && leaks.length === 0;
  const report = {
    suite: "emoji-gif",
    timestamp: new Date().toISOString(),
    durationMs,
    ok,
    passed,
    failed,
    error: fatal ? String(fatal.stack || fatal.message || fatal) : null,
    leaks,
    results,
    shots,
    base: ctx.base,
    webUrl: ctx.webUrl,
    mockProviderPort: mockProvider ? mockProvider.port : null,
    requestsTracked: tracker.requests.length,
    wsFramesTracked: tracker.ws.length,
  };
  fs.mkdirSync(ART, { recursive: true });
  fs.writeFileSync(path.join(ART, "report.json"), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(ART, "console.log"), logs.join("\n"));

  const lines = [];
  lines.push("Siow Emoji & GIF Center E2E");
  lines.push(`timestamp: ${report.timestamp}`);
  lines.push(`durationMs: ${durationMs}`);
  lines.push(`passed: ${passed}  failed: ${failed}  leaks: ${leaks.length}`);
  lines.push(`result: ${ok ? "PASS" : "FAIL"}`);
  lines.push(`base: ${ctx.base}`);
  lines.push(`webUrl: ${ctx.webUrl}`);
  lines.push("");
  for (const r of results) {
    lines.push(`${r.ok ? "PASS" : "FAIL"} step ${String(r.id).padStart(2, "0")}: ${r.name} (${r.ms} ms)`);
    if (r.ok && r.detail) lines.push(`     ${r.detail}`);
    if (!r.ok && r.error) lines.push(`     ${String(r.error).split("\n").join("\n     ")}`);
  }
  if (fatal) lines.push("", `FATAL: ${String(fatal.stack || fatal.message || fatal)}`);
  if (leaks.length) {
    lines.push("", "LEAK CHECK FAILURES:");
    for (const l of leaks) lines.push(`- ${l}`);
  }
  lines.push("", `screenshots: ${shots.join(", ") || "(none)"}`);
  fs.writeFileSync(path.join(ART, "summary.txt"), lines.join("\n") + "\n");
  return { ok, passed, failed };
}

let exitError = null;
try {
  fs.mkdirSync(ART, { recursive: true });
  console.log("Starting mock GIF provider, static web server, and headless Siow server...");
  mockProvider = await startMockGifProvider();
  mock.log = mockProvider.log;
  ctx.mock = mockProvider;
  web = await startStaticServer(path.join(ROOT, "dist"));
  dataDir = makeTempDir("siow-emoji-gif-");
  const port = await getFreePort();
  const base = `http://127.0.0.1:${port}`;
  server = await startHeadlessServer({
    dataDir,
    port,
    ownerUser: "owner",
    ownerPass: "OwnerPass!123",
    ownerDisplay: "Server Owner",
    name: "Siow Emoji GIF E2E Server",
    maxUploadMb: 20,
    exe: TEST_SERVER_EXE,
    extraArgs: [
      "--gif-provider",
      "giphy",
      "--gif-key",
      "test-gif-key",
      "--gif-base-url",
      mockProvider.url,
      "--gif-allow-private",
    ],
  });

  const ownerLogin = await apiLogin(base, "owner", "OwnerPass!123");
  const bobReg = await apiRegister(base, ownerLogin.token, {
    username: "bob",
    display: "Bob",
    password: "BobPass!123",
  });
  const aliceReg = await apiRegister(base, ownerLogin.token, {
    username: "alice",
    display: "Alice",
    password: "AlicePass!123",
  });
  const channels = await apiChannels(base, ownerLogin.token);
  const general = channels.find((c) => c.name === "general");
  assert(general, "general channel exists on the fresh test server");

  browser = await launchBrowser();
  Object.assign(ctx, {
    base,
    webUrl: web.url,
    dataDir,
    server,
    mock: mockProvider,
    browser,
    generalId: general.id,
  });

  const openUser = async (label, credentials, token, user) => {
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "en-US" });
    const page = await newTrackedPage(context, label, tracker, logs);
    await loginViaUi(page, { webUrl: web.url, baseUrl: base, user: credentials });
    return { page, context, token, user };
  };

  ctx.owner = await openUser(
    "owner",
    { username: "owner", password: "OwnerPass!123" },
    ownerLogin.token,
    ownerLogin.user
  );
  ctx.alice = await openUser(
    "alice",
    { username: "alice", password: "AlicePass!123" },
    aliceReg.token,
    aliceReg.user
  );
  ctx.bob = await openUser(
    "bob",
    { username: "bob", password: "BobPass!123" },
    bobReg.token,
    bobReg.user
  );
  ctx.users = { owner: ctx.owner, alice: ctx.alice, bob: ctx.bob };
  console.log(`Server ready at ${base}; mock provider at ${mockProvider.url}`);

  await runAdminSteps(ctx, step);
  await runEmojiSteps(ctx, step);
  await runReactionsSteps(ctx, step);

  // Storage baseline immediately before the GIF steps.
  const baselineStorage = await apiStorage(base, ctx.owner.token);
  assertEqual(baselineStorage.status, 200, `baseline storage report: ${baselineStorage.text}`);
  ctx.storage = { before: baselineStorage.json };

  await runGifSteps(ctx, step);
  await runMiscSteps(ctx, step);
} catch (e) {
  exitError = setupError = e;
  console.error(`\nE2E aborted: ${e && e.stack ? e.stack : e}`);
} finally {
  const leaks = computeLeaks();
  let reportInfo = { ok: false, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
  try {
    reportInfo = writeReports(leaks, setupError);
    console.log(`\nReport: ${path.join(ART, "report.json")}`);
    console.log(`Summary: passed=${reportInfo.passed} failed=${reportInfo.failed} leaks=${leaks.length} -> ${reportInfo.ok ? "PASS" : "FAIL"}`);
  } catch (e) {
    console.error("Failed to write E2E reports:", e);
  }

  // Cleanup: contexts/pages -> browser -> servers -> temp data dir.
  for (const c of ctx.extraContexts || []) {
    try {
      if (c && !c.isClosed()) await c.close();
    } catch {
      // best-effort
    }
  }
  if (ctx.restart && ctx.restart.context) {
    try {
      if (!ctx.restart.context.isClosed()) await ctx.restart.context.close();
    } catch {
      // best-effort
    }
  }
  for (const u of [ctx.owner, ctx.alice, ctx.bob]) {
    try {
      if (u && u.context && !u.context.isClosed()) await u.context.close();
    } catch {
      // best-effort
    }
  }
  if (browser) {
    try {
      await browser.close();
    } catch {
      // best-effort
    }
  }
  try {
    if (ctx.server) await ctx.server.stop();
  } catch {
    // best-effort
  }
  try {
    if (server && server !== ctx.server) await server.stop();
  } catch {
    // best-effort
  }
  try {
    if (web) await web.close();
  } catch {
    // best-effort
  }
  try {
    if (mockProvider) await mockProvider.close();
  } catch {
    // best-effort
  }
  try {
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // best-effort temp cleanup
  }

  process.exitCode = exitError || leaks.length > 0 || reportInfo.failed > 0 || !reportInfo.ok ? 1 : 0;
}
