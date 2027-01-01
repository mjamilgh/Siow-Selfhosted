#!/usr/bin/env node
// Siow Music command-driven browser E2E.
//
// Real built frontend (dist/) + the real headless Rust server with the music
// fetcher test hooks enabled (examples/music_test_server) + a local provider &
// audio fixture server + Chromium (Playwright).
//
// Commands are typed into the chat composer in a text channel while ordinary
// members are joined to a voice channel. Covers all 13 command-mode scenarios:
//  1. /help lists every command
//  2. /search returns online-provider (Internet Archive + Wikimedia Commons) results
//  3. /play <query> discovers a single match and starts real playback
//  4. /play <number> selects a stored search result
//  5. direct URL playback
//  6. queue display and queue commands via chat
//  7. pause/resume/skip/stop/clear/remove/volume/shuffle/repeat via commands
//  8. radio discovery and live playback
//  9. search/playback errors returned as bot chat messages
// 10. ordinary members (role "member") can use every standard command
// 11. Persian RTL and English LTR command responses
// 12. multiple clients receive synchronized playback/queue updates
// 13. real WebRTC Opus audio frames received and decoded in Chromium
//
// All outputs are written under e2e/artifacts/music-commands/ only. Existing
// artifacts (e2e/artifacts/music/ and others) are never touched. The server
// uses an isolated temporary database directory under the OS temp folder.
import fs from "node:fs";
import http from "node:http";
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

const ART = path.join(ROOT, "e2e", "artifacts", "music-commands");
const FIX = path.join(ROOT, "e2e", "fixtures", "music");
const TEST_SERVER_EXE = path.join(ROOT, "src-tauri", "target", "debug", "examples", "music_test_server.exe");
const FIXTURE_HOST = "music.test";
const CHAT = "music-chat";
const VOICE = "music-room";
const MUSIC_BOT_ID = "siow-music-bot";
const MUSIC_BOT_USERNAME = "siow_music";
const METaint = 4096;

// Start from a clean artifact directory owned by this command-mode E2E.
if (fs.existsSync(ART)) fs.rmSync(ART, { recursive: true, force: true });
fs.mkdirSync(ART, { recursive: true });

const PORT = 41000 + Math.floor(Math.random() * 3000);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_NAME = "Siow Music Commands E2E Server";
const OWNER = { username: "owner", password: "OwnerPass!123", display: "Server Owner" };
const ALICE = { username: "alice", display: "Alice", password: "AlicePass!123" };
const BOB = { username: "bob", display: "Bob", password: "BobPass!123" };
const CAROL = { username: "carol", display: "Carol", password: "CarolPass!123" };

const CC_BY = "https://creativecommons.org/licenses/by/4.0/";
const CC0 = "https://creativecommons.org/publicdomain/zero/1.0/";
const CC_BY_SA = "https://creativecommons.org/licenses/by-sa/4.0/";

const BRIEF = {
  alpha:
    "Alpha Song — Artist A — 3:05 · Provider: Internet Archive · License: CC BY 4.0 (https://creativecommons.org/licenses/by/)",
  beta:
    "Beta Song — Artist B — 2:00 · Provider: Internet Archive · License: CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/)",
  gamma:
    "Gamma Song — Artist C — 2:10 · Provider: Wikimedia Commons · License: CC BY-SA 4.0",
  solo:
    "Solo Dawn — Solo Artist — 3:00 · Provider: Internet Archive · License: CC BY 4.0 (https://creativecommons.org/licenses/by/)",
  direct: (title) =>
    `${title} · Provider: Direct URL · License: User-supplied URL — license not verified by Siow`,
  radio: (title, artist) =>
    `${title}${artist ? ` — ${artist}` : ""} · Provider: Radio Browser · License: Public internet radio stream — license not verified by Siow`,
};

const RADIO_LICENSE_LINE =
  "   Provider: Radio Browser · License: Public internet radio stream — license not verified by Siow (not verified) · Playable: yes";

const logs = [];
const results = [];
const statsReport = {};
const screenshots = [];
let browser = null;
let server = null;
let web = null;
let fixtures = null;
let dataDir = null;
let ownerToken = "";
let voiceId = "";
let chatId = "";
const users = {};
const accounts = {};
const tokens = {};
let shotCounter = 0;
const pages = { alice: null, bob: null, carol: null };
const lastCommandAt = new WeakMap();
let currentStepName = "";

function fx(routePath) {
  return `http://${FIXTURE_HOST}:${fixtures.port}${encodeURI(routePath)}`;
}

async function shot(page, name) {
  shotCounter += 1;
  const base = name.replace(/\.png$/i, "");
  const file = path.join(ART, `${String(shotCounter).padStart(2, "0")}-${base}.png`);
  await page.screenshot({ path: file });
  screenshots.push(path.relative(ROOT, file).replace(/\\/g, "/"));
  return file;
}

async function step(id, name, fn) {
  currentStepName = name;
  const t0 = Date.now();
  try {
    const extra = await fn();
    const ms = Date.now() - t0;
    results.push({ id, name, ok: true, ms, extra: extra ?? null });
    console.log(`  PASS  [${id}] ${name} (${ms} ms)${extra ? "  " + (typeof extra === "string" ? extra : JSON.stringify(extra)) : ""}`);
    return extra;
  } catch (e) {
    const ms = Date.now() - t0;
    results.push({ id, name, ok: false, ms, error: e.stack || e.message });
    console.log(`  FAIL  [${id}] ${name} (${ms} ms)\n        ${String(e.message).split("\n").join("\n        ")}`);
    for (const [label, p] of Object.entries(pages)) {
      if (p && !p.isClosed()) {
        try {
          await p.screenshot({ path: path.join(ART, `FAIL-${label}.png`) });
          screenshots.push(path.relative(ROOT, path.join(ART, `FAIL-${label}.png`)).replace(/\\/g, "/"));
        } catch {
          // ignore
        }
      }
    }
    throw e;
  }
}

// ------------------------------------------------------------- fixture server

function startFixtureServer() {
  // 120-second non-silent Ogg Opus fixture: long enough that a track never
  // ends naturally during the command scenarios.
  const audio = fs.readFileSync(path.join(FIX, "commands", "untagged-120s.ogg"));
  const requests = [];

  const archiveItems = {
    alpha: {
      title: "Alpha Song",
      creator: "Artist A",
      licenseurl: CC_BY,
      file: "alpha.ogg",
      length: "185",
    },
    beta: {
      title: "Beta Song",
      creator: "Artist B",
      licenseurl: CC0,
      file: "beta.ogg",
      length: "120",
    },
    solo: {
      title: "Solo Dawn",
      creator: "Solo Artist",
      licenseurl: CC_BY,
      file: "solo.ogg",
      length: "180",
    },
  };

  const archiveDoc = (id) => {
    const item = archiveItems[id];
    return {
      identifier: id,
      title: item.title,
      creator: item.creator,
      licenseurl: item.licenseurl,
    };
  };

  const sendJson = (res, obj) => {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.length),
      "cache-control": "no-store",
    });
    res.end(body);
  };

  const sendAudio = (req, res, data = audio, mime = "audio/ogg") => {
    res.writeHead(200, {
      "content-type": mime,
      "content-length": String(data.length),
      "accept-ranges": "none",
      "cache-control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : data);
  };

  const serveLiveRadio = (req, res, title) => {
    if (req.method === "HEAD") {
      res.writeHead(200, {
        "content-type": "audio/ogg",
        "icy-metaint": String(METaint),
        "icy-name": title,
        "cache-control": "no-store",
      });
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "audio/ogg",
      "icy-metaint": String(METaint),
      "icy-name": title,
      "cache-control": "no-store",
    });
    let audioPos = 0;
    let nextMetaAt = METaint;
    let stopped = false;
    let metaBlocks = 0;
    const metaBlock = () => {
      const text = Buffer.from(`StreamTitle='${title}';`, "utf8");
      const blocks = Math.max(1, Math.ceil(text.length / 16));
      const meta = Buffer.alloc(1 + blocks * 16);
      meta[0] = blocks;
      text.copy(meta, 1);
      return meta;
    };
    const writeAudio = (maxBytes) => {
      let remaining = maxBytes;
      while (remaining > 0 && audioPos < audio.length) {
        const toMeta = nextMetaAt - audioPos;
        const take = Math.min(remaining, toMeta, audio.length - audioPos);
        if (!res.writableEnded && !res.destroyed) {
          res.write(audio.subarray(audioPos, audioPos + take));
        }
        audioPos += take;
        remaining -= take;
        if (audioPos === nextMetaAt) {
          if (!res.writableEnded && !res.destroyed) res.write(metaBlock());
          nextMetaAt += METaint;
          metaBlocks += 1;
        }
      }
    };
    // Quick initial burst so the server's decoder gets real audio promptly,
    // then a steady live-like pace (about 17 KB/s) without content-length.
    writeAudio(16384);
    const timer = setInterval(() => {
      if (stopped || res.writableEnded || res.destroyed) return;
      if (audioPos >= audio.length) {
        clearInterval(timer);
        res.end();
        return;
      }
      writeAudio(1024);
    }, 60);
    const cleanup = () => {
      stopped = true;
      clearInterval(timer);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  };

  const server = http.createServer((req, res) => {
    let url;
    let pathname = req.url ?? "/";
    try {
      url = new URL(req.url ?? "/", `http://${FIXTURE_HOST}:${server.address()?.port ?? 80}`);
      pathname = decodeURIComponent(url.pathname);
    } catch {
      url = null;
    }
    requests.push({ path: pathname, query: url?.search ?? "", at: Date.now() });
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("method not allowed");
      return;
    }

    // ---- Internet Archive provider routes
    if (pathname === "/ia/advancedsearch.php") {
      const q = (url?.searchParams.get("q") ?? "").toLowerCase();
      let docs = [];
      if (q.includes("moonlight")) docs = [archiveDoc("alpha"), archiveDoc("beta")];
      else if (q.includes("solo")) docs = [archiveDoc("solo")];
      sendJson(res, { response: { numFound: docs.length, docs } });
      return;
    }
    if (pathname.startsWith("/ia/metadata/")) {
      const id = pathname.slice("/ia/metadata/".length);
      const item = archiveItems[id];
      if (!item) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
        return;
      }
      sendJson(res, {
        metadata: {
          title: item.title,
          creator: item.creator,
          length: item.length,
          licenseurl: item.licenseurl,
        },
        files: [{ name: item.file, size: audio.length, length: item.length }],
      });
      return;
    }
    if (pathname.startsWith("/ia/download/")) {
      const rest = pathname.slice("/ia/download/".length);
      const [id, file] = rest.split("/");
      const item = archiveItems[id];
      if (!item || item.file !== file) {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
        return;
      }
      sendAudio(req, res);
      return;
    }

    // ---- Wikimedia Commons provider routes
    if (pathname === "/wm/w/api.php") {
      const gsr = (url?.searchParams.get("gsrsearch") ?? "").toLowerCase();
      if (gsr.includes("moonlight")) {
        sendJson(res, {
          query: {
            pages: [
              {
                title: "File:Gamma Song.ogg",
                imageinfo: [
                  {
                    mime: "audio/ogg",
                    url: fx("/commons/GammaSong.ogg"),
                    duration: 130,
                    size: audio.length,
                    extmetadata: {
                      LicenseShortName: { value: "CC BY-SA 4.0" },
                      Artist: { value: "Artist C" },
                    },
                  },
                ],
              },
            ],
          },
        });
      } else {
        sendJson(res, { batchcomplete: true });
      }
      return;
    }
    if (pathname === "/commons/GammaSong.ogg") {
      sendAudio(req, res);
      return;
    }

    // ---- Radio Browser provider routes
    if (pathname === "/rb/json/stations/search") {
      const name = (url?.searchParams.get("name") ?? "").toLowerCase();
      if (!name.includes("jazz")) {
        sendJson(res, []);
        return;
      }
      sendJson(res, [
        // Invalid entries that must be filtered out by the server.
        {
          name: "Jazz HLS",
          url_resolved: fx("/radio-a.ogg"),
          codec: "OGG",
          lastcheckok: true,
          hls: true,
          tags: "jazz",
          country: "Testland",
        },
        {
          name: "Jazz Offline",
          url_resolved: fx("/radio-b.ogg"),
          codec: "MP3",
          lastcheckok: false,
          hls: false,
          tags: "jazz",
          country: "Testland",
        },
        {
          name: "Jazz Video",
          url_resolved: fx("/radio-a.ogg"),
          codec: "MP4",
          lastcheckok: true,
          hls: false,
          tags: "jazz",
          country: "Testland",
        },
        // Valid public radio stations.
        {
          name: "Jazz FM One",
          url_resolved: fx("/radio-a.ogg"),
          codec: "OGG",
          lastcheckok: true,
          hls: false,
          tags: "jazz, smooth",
          country: "Testland",
        },
        {
          name: "Jazz FM Two",
          url_resolved: fx("/radio-b.ogg"),
          codec: "MP3",
          lastcheckok: true,
          hls: false,
          tags: "jazz, soul",
          country: "Testland",
        },
      ]);
      return;
    }
    if (pathname === "/radio-a.ogg") {
      serveLiveRadio(req, res, "Jazz FM One");
      return;
    }
    if (pathname === "/radio-b.ogg") {
      serveLiveRadio(req, res, "Jazz FM Two");
      return;
    }

    // ---- Direct audio tracks and error fixtures
    const directTracks = new Set([
      "/DirectTone.ogg",
      "/TrackOne.ogg",
      "/TrackTwo.ogg",
      "/TrackThree.ogg",
      "/TrackFour.ogg",
    ]);
    if (directTracks.has(pathname)) {
      sendAudio(req, res);
      return;
    }
    if (pathname === "/missing.ogg") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    if (pathname === "/not-audio") {
      const body = Buffer.from("this is not audio", "utf8");
      res.writeHead(200, {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(body.length),
        "cache-control": "no-store",
      });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }

    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        requests,
        close: () =>
          new Promise((r) => {
            try {
              server.closeAllConnections?.();
            } catch {
              // ignore
            }
            server.close(() => r());
          }),
      });
    });
  });
}

// ------------------------------------------------------------- page helpers

const sel = {
  channel: (name) => `.sidebar .channel:has(.channel-name:text-is("${name}"))`,
  addressInput: 'input[placeholder="chat.example.com or https://chat.example.com:8787"]',
  loginUser: 'form.auth-form input[autocomplete="username"]',
  loginPass: 'form.auth-form input[autocomplete="current-password"]',
  submit: 'form.auth-form button[type="submit"]',
};

async function loginViaUi(page, user) {
  await page.goto(web.url, { waitUntil: "domcontentloaded" });
  await page.locator(".welcome-title").waitFor({ timeout: 15000 });
  await switchToEnglish(page);
  await page.waitForFunction(() => document.documentElement.lang === "en" && document.documentElement.dir === "ltr");
  await page.getByRole("button", { name: "Connect to a server" }).click();
  await page.locator(".connect-inner").waitFor({ timeout: 10000 });
  await page.locator(sel.addressInput).fill(BASE);
  await page.locator(sel.loginUser).fill(user.username);
  await page.locator(sel.loginPass).fill(user.password);
  await page.locator(sel.submit).click();
  await page.locator(".app-shell").waitFor({ timeout: 15000 });
  await waitOnline(page);
}

async function waitOnline(page, timeout = 20000) {
  await page.locator(".app-shell").waitFor({ timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout });
  await page.locator(".sidebar .channel-name").first().waitFor({ timeout });
}

async function openVoiceChannel(page, name = VOICE) {
  await page.locator(sel.channel(name)).click();
  await page.waitForFunction(
    (n) => document.querySelector(".voice-room-head h2")?.textContent?.trim() === n,
    name,
    { timeout: 10000 }
  );
}

async function openTextChannel(page, name = CHAT) {
  await page.locator(sel.channel(name)).click();
  await page.waitForFunction(
    (n) => document.querySelector(".chat-head h2")?.textContent?.trim() === n,
    name,
    { timeout: 10000 }
  );
  await page.locator(".composer-input").waitFor({ timeout: 10000 });
  // Wait until the initial channel history fetch finished (the loading spinner
  // or the empty-state placeholder is replaced by loaded messages/empty state).
  await page.waitForFunction(
    () => !document.querySelector(".chat-state") && Boolean(document.querySelector(".chat-empty, .msg")),
    null,
    { timeout: 10000 }
  );
  await sleep(250);
}

async function voiceJoin(page) {
  // Selecting a voice channel joins immediately (no Join button).
  const barLeave = page.locator('[data-testid="voice-bar-leave"]');
  if (await barLeave.count()) return;
  if (!(await page.locator(".voice-panel.is-connected").count())) {
    await page.locator(".sidebar .channel.active").click();
  }
  await barLeave.waitFor({ timeout: 12000 });
}

async function botTileInfo(page) {
  return page.evaluate(() => {
    const tile = Array.from(document.querySelectorAll(".voice-member-tile")).find((t) =>
      (t.textContent ?? "").includes("Siow Music")
    );
    if (!tile) return null;
    const chip = tile.querySelector(".voice-chip.music");
    return {
      text: (tile.textContent ?? "").replace(/\s+/g, " ").trim(),
      botBadge: tile.querySelector(".tag-bot")?.textContent?.trim() ?? null,
      chip: chip?.textContent?.trim() ?? null,
      chipClass: chip?.className ?? null,
    };
  });
}

async function waitBotTile(page, expectedChip, timeout = 15000) {
  return waitFor(
    async () => {
      const info = await botTileInfo(page);
      if (!info) return false;
      if (expectedChip && info.chip !== expectedChip) return false;
      return info;
    },
    `bot tile with chip ${expectedChip ?? "(any)"}`,
    timeout,
    120
  );
}

async function setMainLanguage(page, lang) {
  await page.locator(".user-dock-actions button:has(svg.lucide-settings)").first().click();
  await page.locator(".modal").waitFor({ timeout: 8000 });
  await page.locator(".lang-card", { hasText: lang === "fa" ? "فارسی" : "English" }).click();
  await page.waitForFunction(
    (l) => document.documentElement.lang === l && document.documentElement.dir === (l === "fa" ? "rtl" : "ltr"),
    lang,
    { timeout: 8000 }
  );
  await page.keyboard.press("Escape");
  await page.locator(".modal").waitFor({ state: "detached", timeout: 8000 });
  await sleep(200);
}

async function countBotMessages(page) {
  return page.locator(".msg.msg-bot").count();
}

async function readBotMessages(page) {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll(".msg.msg-bot")).map((el) => {
      const textEl = el.querySelector(".msg-text");
      return {
        bot: el.getAttribute("data-bot") === "true",
        messageId: el.getAttribute("data-message-id") ?? null,
        author: el.querySelector(".msg-author")?.textContent?.trim() ?? null,
        tag: el.querySelector(".msg-bot-tag")?.textContent?.trim() ?? null,
        text: textEl?.textContent ?? "",
        dirAttr: textEl?.getAttribute("dir") ?? null,
        computedDir: textEl ? getComputedStyle(textEl).direction : null,
        compact: el.classList.contains("compact"),
      };
    })
  );
}

async function userMessageInfo(page) {
  return page.evaluate(() => ({
    count: document.querySelectorAll(".msg:not(.msg-bot)").length,
    texts: Array.from(document.querySelectorAll(".msg:not(.msg-bot) .msg-text")).map((e) => e.textContent ?? ""),
  }));
}

async function assertNoUserChat(page, label) {
  const info = await userMessageInfo(page);
  assertEqual(info.count, 0, `${label}: music-chat must contain bot messages only (found user messages: ${JSON.stringify(info.texts)})`);
}

async function sendCommand(page, text, expectedReplies = 1, { timeout = 25000, label = "" } = {}) {
  const last = lastCommandAt.get(page) ?? 0;
  const wait = 650 - (Date.now() - last);
  if (wait > 0) await sleep(wait);
  const composer = page.locator(".composer-input");
  await composer.waitFor({ timeout: 8000 });
  const beforeBot = await countBotMessages(page);
  const beforeUser = await userMessageInfo(page);
  await composer.fill(text);
  await page.locator(".composer-banner.command").waitFor({ timeout: 3000 });
  await composer.press("Enter");
  lastCommandAt.set(page, Date.now());
  await page.waitForFunction(() => document.querySelector(".composer-input")?.value === "", null, { timeout: 5000 });
  await waitFor(
    async () => (await countBotMessages(page)) >= beforeBot + expectedReplies,
    `${label || text}: expected ${expectedReplies} new bot repl${expectedReplies === 1 ? "y" : "ies"}`,
    timeout,
    100
  );
  await sleep(180);
  const afterBot = await readBotMessages(page);
  const fresh = afterBot.slice(beforeBot);
  assertEqual(
    fresh.length,
    expectedReplies,
    `${label || text}: unexpected number of new bot replies\n  replies: ${JSON.stringify(fresh.map((m) => m.text))}`
  );
  const afterUser = await userMessageInfo(page);
  assertEqual(afterUser.count, beforeUser.count, `${label || text}: command must never create an ordinary chat message`);
  assert(!afterUser.texts.includes(text), `${label || text}: raw command leaked into chat history`);
  for (const reply of fresh) assert(reply.bot, `${label || text}: fresh reply missing data-bot="true": ${JSON.stringify(reply)}`);
  return fresh;
}

async function snapshotBotCounts(pageMap) {
  const out = {};
  for (const [label, page] of Object.entries(pageMap)) out[label] = await countBotMessages(page);
  return out;
}

async function waitAllNewBotMessages(pageMap, before, expected, senderReplies, label) {
  const out = {};
  const senderTexts = senderReplies.map((m) => m.text).join("\n---\n");
  for (const [name, page] of Object.entries(pageMap)) {
    await waitFor(
      async () => (await countBotMessages(page)) >= before[name] + expected,
      `${label}: ${name} receives ${expected} new bot reply(ies)`,
      20000,
      100
    );
    await sleep(180);
    const fresh = (await readBotMessages(page)).slice(before[name]);
    assertEqual(fresh.length, expected, `${label}: ${name} received unexpected reply count`);
    assertEqual(
      fresh.map((m) => m.text).join("\n---\n"),
      senderTexts,
      `${label}: ${name} bot replies must match the sender's synced replies`
    );
    out[name] = fresh;
  }
  return out;
}

async function getMusicState(token = ownerToken) {
  const res = await apiJson(BASE, `/api/channels/${voiceId}/music`, { token });
  assertEqual(res.status, 200, `GET music state: ${res.text}`);
  return res.json.state;
}

async function waitMusicState(predicate, message, timeout = 15000) {
  return waitFor(
    async () => {
      const st = await getMusicState();
      return predicate(st) ? st : false;
    },
    `music state: ${message}`,
    timeout,
    150
  );
}

async function fetchAllChatMessages(token = ownerToken) {
  const all = [];
  let beforeId = null;
  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({ limit: "200" });
    if (beforeId !== null) qs.set("before_id", String(beforeId));
    const res = await apiJson(BASE, `/api/channels/${chatId}/messages?${qs.toString()}`, { token });
    assertEqual(res.status, 200, `list chat messages: ${res.text}`);
    const list = Array.isArray(res.json) ? res.json : [];
    all.unshift(...list);
    if (list.length < 200) break;
    beforeId = list[0]?.id ?? null;
    if (beforeId === null) break;
  }
  return all;
}

/**
 * Measures the audio of the server-hosted music bot as received by this page:
 * the app's own <audio data-key="mic-siow-music-bot"> element (MediaStream from
 * the RTCPeerConnection receiving the bot track) is tapped with a WebAudio
 * AnalyserNode, and the RTCPeerConnection carrying that exact track is located
 * via its receiver track id to read WebRTC inbound-rtp stats before/after.
 */
async function botAudioProbe(page, ms = 1500) {
  return page.evaluate(async (ms) => {
    const el = document.querySelector('audio[data-key="mic-siow-music-bot"]');
    if (!el) return { ok: false, error: "no audio element for bot peer" };
    const stream = el.srcObject;
    if (!stream) return { ok: false, error: "audio element has no MediaStream" };
    const track = stream.getAudioTracks()[0] ?? null;
    const pc =
      (window.__pcs ?? []).find((p) => {
        if (p.connectionState === "closed") return false;
        return p.getReceivers().some((r) => r.track && track && r.track.id === track.id);
      }) ?? null;
    const readStats = async () => {
      if (!pc) return null;
      const report = await pc.getStats();
      let inbound = null;
      let codec = null;
      let remoteOut = null;
      report.forEach((r) => {
        if (r.type === "inbound-rtp" && r.kind === "audio") {
          inbound = {
            packets: r.packetsReceived ?? 0,
            bytes: r.bytesReceived ?? 0,
            energy: r.totalAudioEnergy ?? 0,
            audioLevel: r.audioLevel ?? null,
            jitter: r.jitter ?? null,
            totalSamples: r.totalSamplesReceived ?? 0,
          };
        }
        if (r.type === "codec" && typeof r.mimeType === "string" && r.mimeType.startsWith("audio/")) {
          codec = {
            mimeType: r.mimeType,
            clockRate: r.clockRate ?? null,
            channels: r.channels ?? null,
            sdpFmtpLine: r.sdpFmtpLine ?? null,
          };
        }
        if (r.type === "remote-outbound-rtp" && r.kind === "audio") {
          remoteOut = { packets: r.packetsSent ?? 0, bytes: r.bytesSent ?? 0 };
        }
      });
      return { state: pc.connectionState, inbound, codec, remoteOut };
    };
    const before = await readStats();
    let analyser = { state: "skipped" };
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      const src = ctx.createMediaStreamSource(stream);
      const node = ctx.createAnalyser();
      node.fftSize = 2048;
      const gain = ctx.createGain();
      gain.gain.value = 0.00001;
      src.connect(node);
      node.connect(gain);
      gain.connect(ctx.destination);
      if (ctx.state === "suspended") await ctx.resume();
      const buf = new Float32Array(node.fftSize);
      const t0 = performance.now();
      let peak = 0;
      let sumSq = 0;
      let count = 0;
      let frames = 0;
      let activeFrames = 0;
      while (performance.now() - t0 < ms) {
        node.getFloatTimeDomainData(buf);
        let fp = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = buf[i];
          const a = Math.abs(v);
          if (a > fp) fp = a;
          sumSq += v * v;
          count++;
        }
        if (fp > peak) peak = fp;
        if (fp > 0.002) activeFrames++;
        frames++;
        await new Promise((r) => setTimeout(r, 40));
      }
      analyser = {
        state: ctx.state,
        sampleRate: ctx.sampleRate,
        peak,
        rms: Math.sqrt(sumSq / Math.max(1, count)),
        frames,
        activeFrames,
      };
      await ctx.close();
    } catch (e) {
      analyser = { state: "error", error: String((e && e.message) || e) };
    }
    const after = await readStats();
    return {
      ok: true,
      key: el.dataset.key,
      paused: el.paused,
      muted: el.muted,
      readyState: el.readyState,
      streamActive: stream.active,
      trackId: track?.id ?? null,
      trackReadyState: track?.readyState ?? null,
      trackMuted: track?.muted ?? null,
      pcFound: Boolean(pc),
      before,
      after,
      analyser,
    };
  }, ms);
}

function assertRealAudio(probe, label) {
  assert(probe.ok, `${label}: audio probe failed: ${JSON.stringify(probe)}`);
  assert(probe.pcFound, `${label}: no RTCPeerConnection found carrying the bot track`);
  assert(probe.after, `${label}: missing WebRTC stats`);
  assert(probe.before.inbound && probe.after.inbound, `${label}: missing inbound-rtp audio stats`);
  assert(probe.after.state === "connected", `${label}: bot peer state ${probe.after.state}`);
  assert(
    probe.after.inbound.packets > probe.before.inbound.packets,
    `${label}: inbound RTP audio packets did not increase (${probe.before.inbound.packets} -> ${probe.after.inbound.packets})`
  );
  assert(
    probe.after.inbound.bytes > probe.before.inbound.bytes,
    `${label}: inbound RTP audio bytes did not increase (${probe.before.inbound.bytes} -> ${probe.after.inbound.bytes})`
  );
  assert(
    probe.after.inbound.energy > probe.before.inbound.energy,
    `${label}: WebRTC totalAudioEnergy did not increase (${probe.before.inbound.energy} -> ${probe.after.inbound.energy})`
  );
  assert(
    String(probe.after.codec?.mimeType ?? "").toLowerCase().includes("opus"),
    `${label}: expected an Opus codec, got ${JSON.stringify(probe.after.codec)}`
  );
  assert(probe.analyser && probe.analyser.state === "running", `${label}: WebAudio analyser not running: ${JSON.stringify(probe.analyser)}`);
  assert(probe.analyser.peak > 0.01, `${label}: decoded remote audio is silent (peak ${probe.analyser.peak})`);
  assert(probe.analyser.activeFrames > 0, `${label}: no active analyser frames`);
}

// ------------------------------------------------------------------- run tests

try {
  console.log(`Starting provider/audio fixture server, isolated test server on ${BASE}, static frontend server...`);
  fixtures = await startFixtureServer();
  dataDir = makeTempDir("siow-music-commands-e2e-");
  const serverArgs = [
    "--music-test-host",
    FIXTURE_HOST,
    "--music-read-timeout-ms",
    "3500",
    "--music-provider",
    `archive=http://${FIXTURE_HOST}:${fixtures.port}/ia`,
    "--music-provider",
    `commons=http://${FIXTURE_HOST}:${fixtures.port}/wm`,
    "--music-provider",
    `radio=http://${FIXTURE_HOST}:${fixtures.port}/rb`,
  ];
  server = await startHeadlessServer({
    exe: TEST_SERVER_EXE,
    dataDir,
    port: PORT,
    name: SERVER_NAME,
    ownerUser: OWNER.username,
    ownerPass: OWNER.password,
    ownerDisplay: OWNER.display,
    maxUploadMb: 5,
    extraArgs: serverArgs,
  });
  web = await startStaticServer();
  statsReport.fixturePort = fixtures.port;
  statsReport.serverBase = BASE;
  statsReport.fixtureOverrides = serverArgs;

  const pageMap = { alice: null, bob: null, carol: null };

  await step(0, "Setup: isolated server, ordinary-member accounts, channels, 3 UI logins joined to voice", async () => {
    const login = await apiLogin(BASE, OWNER.username, OWNER.password);
    ownerToken = login.token;
    assert(ownerToken, "owner token");
    const register = async (user, key) => {
      const invite = await apiCreateInvite(BASE, ownerToken);
      const res = await apiJson(BASE, "/api/auth/register", {
        method: "POST",
        body: {
          invite_code: invite.code,
          username: user.username,
          display_name: user.display,
          password: user.password,
        },
      });
      assert(res.status >= 200 && res.status < 300, `register ${user.username} failed: ${res.status} ${res.text}`);
      assertEqual(res.json.user.role, "member", `${user.username} must be an ordinary member`);
      assertEqual(res.json.user.is_owner, false, `${user.username} must not be owner`);
      users[key] = res.json.user;
      accounts[key] = user;
      tokens[key] = res.json.token;
      return res.json.user;
    };
    await register(ALICE, "alice");
    await register(BOB, "bob");
    await register(CAROL, "carol");

    const voiceRes = await apiJson(BASE, "/api/channels", {
      method: "POST",
      token: ownerToken,
      body: { name: "Music Room", kind: "voice" },
    });
    assertEqual(voiceRes.status, 200, `create voice channel: ${voiceRes.text}`);
    assertEqual(voiceRes.json.name, VOICE, "normalized voice channel name");
    assertEqual(voiceRes.json.kind, "voice", "voice channel kind");
    voiceId = voiceRes.json.id;

    const chatRes = await apiJson(BASE, "/api/channels", {
      method: "POST",
      token: ownerToken,
      body: { name: "Music Chat", kind: "text" },
    });
    assertEqual(chatRes.status, 200, `create text channel: ${chatRes.text}`);
    assertEqual(chatRes.json.name, CHAT, "normalized text channel name");
    assertEqual(chatRes.json.kind, "text", "text channel kind");
    chatId = chatRes.json.id;

    browser = await launchBrowser({ headless: process.env.SIOW_HEADED ? false : true });
    async function makeContext(label) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "en-US" });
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
    const ctxAlice = await makeContext("alice");
    const ctxBob = await makeContext("bob");
    const ctxCarol = await makeContext("carol");
    pageMap.alice = pages.alice = ctxAlice.page;
    pageMap.bob = pages.bob = ctxBob.page;
    pageMap.carol = pages.carol = ctxCarol.page;
    const pageA = pageMap.alice;
    const pageB = pageMap.bob;
    const pageC = pageMap.carol;

    for (const [page, user] of [
      [pageA, ALICE],
      [pageB, BOB],
      [pageC, CAROL],
    ]) {
      await loginViaUi(page, user);
    }

    // Every user joins the voice channel through the real UI, then moves to
    // the text channel to issue commands while remaining connected to voice.
    for (const page of [pageA, pageB, pageC]) {
      await openVoiceChannel(page, VOICE);
      await voiceJoin(page);
    }
    // Wait until all three human tiles are visible in the voice room.
    await waitFor(
      async () => {
        const tiles = await pageA.evaluate(() =>
          Array.from(document.querySelectorAll(".voice-member-tile")).map((t) => (t.textContent ?? "").replace(/\s+/g, " ").trim())
        );
        return ["Alice", "Bob", "Carol"].every((name) => tiles.some((t) => t.includes(name))) ? tiles : false;
      },
      "all three members visible in the voice room",
      15000,
      150
    );
    for (const page of [pageA, pageB, pageC]) {
      await openTextChannel(page, CHAT);
      assertEqual(await page.locator(".voice-panel.is-connected").count(), 1, "still joined to voice after switching to text channel");
      await assertNoUserChat(page, "setup");
      assertEqual(await countBotMessages(page), 0, "fresh music-chat starts empty");
    }
    await shot(pageA, "setup-alice-music-chat.png");
    return `voice=${VOICE} chat=${CHAT} users=alice,bob,carol(member)`;
  });

  const pageA = pages.alice;
  const pageB = pages.bob;
  const pageC = pages.carol;
  const allPages = { alice: pageA, bob: pageB, carol: pageC };

  // ============================================================ 1. /help

  await step(1, "/help displays the available music commands", async () => {
    const replies = await sendCommand(pageA, "/help", 1, { label: "/help" });
    const help = replies[0];
    assert(help.text.startsWith("Siow Music commands"), `help first line: ${help.text.slice(0, 80)}`);
    assert(help.text.includes("Commands are never posted as chat messages."), "help must explain commands are not chat");
    for (const needle of [
      "/play <song, artist or URL>",
      "/search <text>",
      "/play <number>",
      "/radio <station or query>",
      "/queue",
      "/nowplaying (or /np)",
      "/pause",
      "/resume",
      "/skip",
      "/stop",
      "/clear",
      "/remove <number>",
      "/volume <0-100>",
      "/shuffle",
      "/repeat off|one|all",
      "/join",
      "/leave",
      "/help",
    ]) {
      assert(help.text.includes(needle), `help must list ${needle}`);
    }
    assert(help.text.includes("CC BY") && help.text.includes("public-domain"), "help must document license policy");
    assertEqual(help.author, "Siow Music", "first non-compact bot message author");
    assertEqual(help.tag, "Bot", "first non-compact bot message tag");
    assertEqual(help.dirAttr, "auto", "bot message text uses dir=auto");
    assertEqual(help.computedDir, "ltr", "English help renders LTR");
    assertEqual(await pageA.evaluate(() => document.documentElement.lang), "en", "UI language EN");
    assertEqual(await pageA.evaluate(() => document.documentElement.dir), "ltr", "UI direction LTR");
    await assertNoUserChat(pageA, "/help");
    statsReport.helpPreview = help.text.split("\n").slice(0, 4);
    await shot(pageA, "help-commands.png");
    return `${help.text.split("\n").length} lines, ${help.text.length} chars`;
  });

  // ============================================================ 2. /search

  await step(2, "/search returns online-provider results (Archive + Commons) with metadata", async () => {
    const reqStart = fixtures.requests.length;
    const replies = await sendCommand(pageA, "/search moonlight", 1, { label: "/search moonlight" });
    const listing = replies[0].text;
    const header =
      'Search results for "moonlight" — 3 playable match(es). Use /play <number> to choose; results expire in 5 minute(s).';
    assert(listing.startsWith(header), `search header mismatch:\n${listing.split("\n")[0]}`);
    assert(listing.includes("1. Alpha Song — Artist A · 3:05"), "result 1 title/artist/duration");
    assert(listing.includes("2. Gamma Song — Artist C · 2:10"), "result 2 title/artist/duration (Commons)");
    assert(listing.includes("3. Beta Song — Artist B · 2:00"), "result 3 title/artist/duration");
    assert(
      listing.indexOf("1. Alpha Song") < listing.indexOf("2. Gamma Song") &&
        listing.indexOf("2. Gamma Song") < listing.indexOf("3. Beta Song"),
      "providers interleave in deterministic numbered order"
    );
    assert(
      listing.includes(
        "Provider: Internet Archive · License: CC BY 4.0 (verified) (https://creativecommons.org/licenses/by/) · Playable: yes"
      ),
      "result 1 provider/license/playable line"
    );
    assert(
      listing.includes("Provider: Wikimedia Commons · License: CC BY-SA 4.0 (verified) · Playable: yes"),
      "result 2 provider/license/playable line"
    );
    assert(
      listing.includes(
        "Provider: Internet Archive · License: CC0 1.0 (verified) (https://creativecommons.org/publicdomain/zero/1.0/) · Playable: yes"
      ),
      "result 3 provider/license/playable line"
    );
    const reqs = fixtures.requests.slice(reqStart).map((r) => r.path);
    for (const expected of ["/ia/advancedsearch.php", "/ia/metadata/alpha", "/ia/metadata/beta", "/wm/w/api.php"]) {
      assert(reqs.includes(expected), `fixture must receive ${expected}; got ${[...new Set(reqs)].join(", ")}`);
    }
    const st = await getMusicState();
    assertEqual(st.active, false, "/search must not autoplay or create a session");
    await assertNoUserChat(pageA, "/search");
    statsReport.searchPreview = listing;
    await shot(pageA, "search-online-results.png");
    return `3 results from ${new Set(["Internet Archive", "Wikimedia Commons"]).size} providers; no autoplay`;
  });

  // ============================================================ 3. /play <query>

  await step(3, "/play <query> discovers a single match, starts playback and posts real Now playing", async () => {
    const replies = await sendCommand(pageA, "/play solo", 2, { label: "/play solo", timeout: 30000 });
    const loading = replies[0].text;
    const playing = replies[1].text;
    assertEqual(loading, `Loading: ${BRIEF.solo}. I will confirm once real audio starts.`, "single-match loading reply");
    assert(playing.startsWith("Now playing: Solo Dawn — Solo Artist — 3:00"), `now playing reply: ${playing}`);
    assert(playing.includes("Provider: Internet Archive"), "now playing provider");
    assert(playing.includes("License: CC BY 4.0 (https://creativecommons.org/licenses/by/)"), "now playing license");
    const st = await waitMusicState(
      (s) => s.active === true && s.status === "playing" && s.current_track?.title === "Solo Dawn",
      "Solo Dawn playing after /play solo"
    );
    assertEqual(st.current_track.provider, "archive", "current track provider");
    assertEqual(st.current_track.license, "CC BY 4.0", "verified license exposed on state DTO");
    assertEqual(st.current_track.requested_by?.display_name, "Alice", "requested by Alice");
    assertEqual(st.queue.length, 0, "queue empty after single-match play");
    assertEqual(st.volume, 80, "default volume 80");
    assert(fixtures.requests.some((r) => r.path === "/ia/download/solo/solo.ogg"), "Archive audio fixture requested");
    await assertNoUserChat(pageA, "/play solo");
    await shot(pageA, "play-query-started.png");

    // Voice room UI shows the bot as a playing participant.
    await openVoiceChannel(pageA, VOICE);
    const tile = await waitBotTile(pageA, "Playing", 15000);
    assert(tile.text.includes("Siow Music"), `bot tile text: ${tile.text}`);
    assertEqual(tile.botBadge, "Music bot", "bot tile badge");
    assert(tile.chipClass.includes("is-playing"), `bot chip playing class: ${tile.chipClass}`);
    await shot(pageA, "voice-room-bot-playing.png");
    await openTextChannel(pageA, CHAT);
    await waitFor(async () => (await countBotMessages(pageA)) >= 4, "Alice chat reloaded after voice view", 10000, 100);

    const npReplies = await sendCommand(pageA, "/np", 1, { label: "/np" });
    const expectedNp = `Now playing: ${BRIEF.solo}\nStatus: playing · Volume: 80% · Queue: 0`;
    assertEqual(npReplies[0].text, expectedNp, "/np while solo playing");
    const st2 = await getMusicState();
    assertEqual(st2.status, "playing", "still playing after UI channel switch");
    return "single result auto-played; real Now playing + voice tile + /np";
  });

  // ============================================================ 4. /play <number>

  await step(4, "/play <number> selects a stored search result and queues it", async () => {
    const listing = await sendCommand(pageA, "/search moonlight", 1, { label: "/search moonlight (again)" });
    assert(listing[0].text.includes("3 playable match(es)"), "re-search lists 3 results");
    const replies = await sendCommand(pageA, "/play 2", 1, { label: "/play 2" });
    assertEqual(replies[0].text, `Added to queue (#1): ${BRIEF.gamma}.`, "/play 2 selects Gamma Song from Commons");
    const st = await waitMusicState(
      (s) => s.current_track?.title === "Solo Dawn" && s.queue.length === 1 && s.queue[0]?.title === "Gamma Song",
      "Gamma queued behind Solo Dawn"
    );
    assertEqual(st.queue[0].provider, "commons", "queued track provider");
    assertEqual(st.queue[0].license, "CC BY-SA 4.0", "queued track license");
    const q = await sendCommand(pageA, "/queue", 1, { label: "/queue after /play 2" });
    assert(
      q[0].text.startsWith("Queue (1 waiting) — volume 80% · shuffle off · repeat off\nCurrent: "),
      `queue header: ${q[0].text}`
    );
    assert(q[0].text.includes(`Current: ${BRIEF.solo}`), "queue current Solo Dawn");
    assert(q[0].text.includes(`\n1. ${BRIEF.gamma}`), "queue item 1 Gamma");
    await assertNoUserChat(pageA, "/play 2");
    await shot(pageA, "play-number-queued.png");

    // Clean up the session so the next scenario starts a direct URL from idle.
    const stop = await sendCommand(pageA, "/stop", 1, { label: "/stop after /play 2" });
    assertEqual(stop[0].text, "Stopped playback, cleared the queue and left the voice channel.", "stop reply");
    assertEqual((await getMusicState()).active, false, "session ended after stop");
    return "Gamma Song (Commons result 2) queued; queue shown; session stopped";
  });

  // ============================================================ 5. direct URL

  await step(5, "/play <direct URL> starts real playback of a direct audio link", async () => {
    const url = fx("/DirectTone.ogg");
    const replies = await sendCommand(pageA, `/play ${url}`, 2, { label: "/play direct URL", timeout: 30000 });
    assertEqual(
      replies[0].text,
      `Loading: ${BRIEF.direct("DirectTone")}. I will confirm once real audio starts.`,
      "direct loading reply"
    );
    assertEqual(replies[1].text, `Now playing: ${BRIEF.direct("DirectTone")}.`, "direct now playing reply");
    const st = await waitMusicState(
      (s) => s.active === true && s.status === "playing" && s.current_track?.title === "DirectTone",
      "DirectTone playing"
    );
    assertEqual(st.current_track.provider, "direct", "direct provider");
    assertEqual(st.current_track.source, "direct", "direct source");
    assertEqual(st.current_track.license, null, "direct URL license is not presented as verified");
    assert(fixtures.requests.some((r) => r.path === "/DirectTone.ogg"), "direct audio requested");
    await assertNoUserChat(pageA, "/play direct");
    await shot(pageA, "direct-url-playing.png");
    return "DirectTone playing from direct URL";
  });

  // ============================================================ 6. queue commands

  await step(6, "Queue display/commands via chat: add, show, duplicate rejection, remove", async () => {
    const add = async (path, position) => {
      const title = path.replace(/^\//, "").replace(/\.ogg$/, "");
      const r = await sendCommand(pageA, `/play ${fx(path)}`, 1, { label: `/play ${path}` });
      assertEqual(r[0].text, `Added to queue (#${position}): ${BRIEF.direct(title)}.`, `queue add #${position}`);
    };
    await add("/TrackOne.ogg", 1);
    await add("/TrackTwo.ogg", 2);
    await add("/TrackThree.ogg", 3);

    const queue = await sendCommand(pageA, "/queue", 1, { label: "/queue (3 waiting)" });
    const expectedQueue = [
      "Queue (3 waiting) — volume 80% · shuffle off · repeat off",
      `Current: ${BRIEF.direct("DirectTone")}`,
      `1. ${BRIEF.direct("TrackOne")}`,
      `2. ${BRIEF.direct("TrackTwo")}`,
      `3. ${BRIEF.direct("TrackThree")}`,
    ].join("\n");
    assertEqual(queue[0].text, expectedQueue, "queue listing with 3 waiting");
    const st = await getMusicState();
    assertEqual(st.queue.map((t) => t.title).join(","), "TrackOne,TrackTwo,TrackThree", "authoritative queue order");

    const dup = await sendCommand(pageA, `/play ${fx("/TrackOne.ogg")}`, 1, { label: "duplicate TrackOne" });
    assertEqual(dup[0].text, "That track is already playing or in the queue.", "duplicate rejection");
    await assertNoUserChat(pageA, "/queue");
    await shot(pageA, "queue-three-waiting.png");

    const removed = await sendCommand(pageA, "/remove 2", 1, { label: "/remove 2" });
    assertEqual(removed[0].text, `Removed from queue: ${BRIEF.direct("TrackTwo")}.`, "remove queue item 2");
    const queue2 = await sendCommand(pageA, "/queue", 1, { label: "/queue after remove" });
    const expectedQueue2 = [
      "Queue (2 waiting) — volume 80% · shuffle off · repeat off",
      `Current: ${BRIEF.direct("DirectTone")}`,
      `1. ${BRIEF.direct("TrackOne")}`,
      `2. ${BRIEF.direct("TrackThree")}`,
    ].join("\n");
    assertEqual(queue2[0].text, expectedQueue2, "queue after removing item 2");
    const badRemove = await sendCommand(pageA, "/remove 9", 1, { label: "/remove 9" });
    assertEqual(badRemove[0].text, "Choose a queue item number between 1 and 2.", "out-of-range remove error");
    return "3 queued, full /queue, duplicate rejected, /remove 2, out-of-range /remove 9";
  });

  // ============================================================ 7. controls

  await step(7, "Controls via commands: pause, resume, volume, skip, shuffle, repeat, queue, clear, remove, stop", async () => {
    // State: DirectTone playing, queue [TrackOne, TrackThree].
    const paused = await sendCommand(pageA, "/pause", 1, { label: "/pause" });
    assertEqual(paused[0].text, "Paused: DirectTone. Use /resume to continue.", "pause reply");
    await waitMusicState((s) => s.status === "paused", "paused state");
    const npPaused = await sendCommand(pageA, "/np", 1, { label: "/np paused" });
    assert(npPaused[0].text.includes(BRIEF.direct("DirectTone")), `paused /np track: ${npPaused[0].text}`);
    assert(npPaused[0].text.includes("Status: paused"), "paused /np status");
    assert(npPaused[0].text.includes("Volume: 80% · Queue: 2"), "paused /np volume/queue");

    const resumed = await sendCommand(pageA, "/resume", 1, { label: "/resume" });
    assertEqual(resumed[0].text, "Resumed: DirectTone.", "resume reply");
    await waitMusicState((s) => s.status === "playing", "resumed playing state");

    const vol = await sendCommand(pageA, "/volume 35", 1, { label: "/volume 35" });
    assertEqual(vol[0].text, "Volume set to 35%.", "volume set 35");
    await waitMusicState((s) => s.volume === 35, "volume 35 in state");
    const volBack = await sendCommand(pageA, "/volume 80", 1, { label: "/volume 80" });
    assertEqual(volBack[0].text, "Volume set to 80%.", "volume reset 80");
    await waitMusicState((s) => s.volume === 80, "volume 80 in state");

    // Skip moves from DirectTone to the first queued track (TrackOne).
    const skipped = await sendCommand(pageA, "/skip", 2, { label: "/skip to TrackOne", timeout: 30000 });
    assertEqual(skipped[0].text, "Skipped: DirectTone.", "skip reply");
    assertEqual(skipped[1].text, `Now playing: ${BRIEF.direct("TrackOne")}.`, "skip auto-start reply");
    await waitMusicState(
      (s) => s.status === "playing" && s.current_track?.title === "TrackOne" && s.queue.length === 1 && s.queue[0]?.title === "TrackThree",
      "TrackOne playing, TrackThree waiting"
    );

    const shOn = await sendCommand(pageA, "/shuffle", 1, { label: "/shuffle" });
    assertEqual(shOn[0].text, "Shuffle is now on.", "shuffle on");
    await waitMusicState((s) => s.shuffle === true, "shuffle true in state");
    const shOff = await sendCommand(pageA, "/shuffle off", 1, { label: "/shuffle off" });
    assertEqual(shOff[0].text, "Shuffle is now off.", "shuffle off");
    await waitMusicState((s) => s.shuffle === false, "shuffle false in state");

    const repOne = await sendCommand(pageA, "/repeat one", 1, { label: "/repeat one" });
    assertEqual(repOne[0].text, "Repeat mode set to one.", "repeat one");
    await waitMusicState((s) => s.repeat === "one", "repeat one in state");
    const repAll = await sendCommand(pageA, "/repeat all", 1, { label: "/repeat all" });
    assertEqual(repAll[0].text, "Repeat mode set to all.", "repeat all");
    await waitMusicState((s) => s.repeat === "all", "repeat all in state");
    const repOff = await sendCommand(pageA, "/repeat off", 1, { label: "/repeat off" });
    assertEqual(repOff[0].text, "Repeat mode set to off.", "repeat off");
    await waitMusicState((s) => s.repeat === "off", "repeat off in state");

    const removed = await sendCommand(pageA, "/remove 1", 1, { label: "/remove last queued" });
    assertEqual(removed[0].text, `Removed from queue: ${BRIEF.direct("TrackThree")}.`, "remove TrackThree");
    const q0 = await sendCommand(pageA, "/queue", 1, { label: "/queue 0 waiting" });
    assertEqual(
      q0[0].text,
      `Queue (0 waiting) — volume 80% · shuffle off · repeat off\nCurrent: ${BRIEF.direct("TrackOne")}`,
      "queue header with current only"
    );

    // Clear two fresh queue items, then clear again on an empty queue.
    const addTwo = await sendCommand(pageA, `/play ${fx("/TrackTwo.ogg")}`, 1, { label: "queue TrackTwo" });
    assertEqual(addTwo[0].text, `Added to queue (#1): ${BRIEF.direct("TrackTwo")}.`, "queue TrackTwo again");
    const addFour = await sendCommand(pageA, `/play ${fx("/TrackFour.ogg")}`, 1, { label: "queue TrackFour" });
    assertEqual(addFour[0].text, `Added to queue (#2): ${BRIEF.direct("TrackFour")}.`, "queue TrackFour");
    const cleared = await sendCommand(pageA, "/clear", 1, { label: "/clear" });
    assertEqual(cleared[0].text, "Cleared 2 queued track(s).", "clear 2 queued tracks");
    await waitMusicState((s) => s.queue.length === 0 && s.current_track?.title === "TrackOne", "queue cleared, TrackOne still playing");
    const clearedEmpty = await sendCommand(pageA, "/clear", 1, { label: "/clear empty" });
    assertEqual(clearedEmpty[0].text, "The queue is empty.", "clear on empty queue");

    // Skip with nothing queued -> idle, second skip reports idle.
    const skipIdle = await sendCommand(pageA, "/skip", 1, { label: "/skip to idle" });
    assertEqual(skipIdle[0].text, "Skipped: TrackOne.", "skip last current track");
    await waitMusicState((s) => s.status === "idle" && s.current_track === null, "session idle after skip");
    const skipNone = await sendCommand(pageA, "/skip", 1, { label: "/skip while idle" });
    assertEqual(skipNone[0].text, "Skipped. Nothing is queued; playback is idle.", "skip while idle");
    const npIdle = await sendCommand(pageA, "/np", 1, { label: "/np idle" });
    assertEqual(
      npIdle[0].text,
      "Nothing is playing in this voice channel. Use /play <song or URL> or /radio <station>.",
      "np idle reply"
    );
    await assertNoUserChat(pageA, "/controls");
    await shot(pageA, "controls-idle.png");

    const stopped = await sendCommand(pageA, "/stop", 1, { label: "/stop idle session" });
    assertEqual(stopped[0].text, "Stopped playback, cleared the queue and left the voice channel.", "stop idle session reply");
    assertEqual((await getMusicState()).active, false, "session inactive after /stop");
    return "pause/resume/volume/skip/shuffle/repeat/remove/queue/clear/skip-idle/np-idle/stop all verified";
  });

  // ============================================================ 8. radio

  await step(8, "Radio discovery and live playback: /radio lists stations, /play <n> plays live stream", async () => {
    const listingReplies = await sendCommand(pageA, "/radio jazz", 1, { label: "/radio jazz", timeout: 30000 });
    const listing = listingReplies[0].text;
    const header = 'Radio stations for "jazz" — 2 stream(s). Use /play <number> to choose; results expire in 5 minute(s).';
    assert(listing.startsWith(header), `radio listing header: ${listing.split("\n")[0]}`);
    assert(listing.includes("1. Jazz FM One — jazz, smooth"), "station 1 title/tags");
    assert(listing.includes("2. Jazz FM Two — jazz, soul"), "station 2 title/tags");
    assertEqual(listing.split(RADIO_LICENSE_LINE).length - 1, 2, "both stations show unverified radio license line");
    assert(!listing.includes("Jazz HLS"), "HLS station filtered out");
    assert(!listing.includes("Jazz Offline"), "unchecked station filtered out");
    assert(!listing.includes("Jazz Video"), "unsupported-codec station filtered out");
    assertEqual((await getMusicState()).active, false, "multi-station /radio must not autoplay");
    await shot(pageA, "radio-stations.png");

    const playReplies = await sendCommand(pageA, "/play 2", 2, { label: "/play 2 radio", timeout: 30000 });
    assert(playReplies[0].text.startsWith("Loading: Jazz FM Two"), `radio loading reply: ${playReplies[0].text}`);
    assert(playReplies[0].text.includes("Provider: Radio Browser"), "radio loading provider");
    assert(playReplies[0].text.includes("Public internet radio stream — license not verified by Siow"), "radio loading license warning");
    assert(playReplies[1].text.startsWith("Now playing: Jazz FM Two"), `radio now playing reply: ${playReplies[1].text}`);
    assert(playReplies[1].text.includes("Provider: Radio Browser"), "radio now playing provider");
    assert(playReplies[1].text.includes("Public internet radio stream — license not verified by Siow"), "radio now playing warning");

    const st = await waitMusicState(
      (s) => s.active === true && s.status === "playing" && s.current_track?.title === "Jazz FM Two",
      "Jazz FM Two playing"
    );
    assertEqual(st.current_track.source, "radio", "radio source");
    assertEqual(st.current_track.is_live, true, "live stream flag");
    assertEqual(st.current_track.provider, "radio", "radio provider");
    assertEqual(st.current_track.license, null, "radio license not exposed as verified");
    assert(fixtures.requests.some((r) => r.path === "/radio-b.ogg"), "radio-b live stream requested");

    const np = await sendCommand(pageA, "/np", 1, { label: "/np radio" });
    assert(np[0].text.startsWith("Now playing: Jazz FM Two"), `radio /np title: ${np[0].text}`);
    assert(np[0].text.includes("Status: playing"), "radio /np playing");
    assert(np[0].text.includes("Volume: 80%"), "radio /np volume");
    assert(np[0].text.includes("Provider: Radio Browser"), "radio /np provider");
    assert(np[0].text.includes("Public internet radio stream — license not verified by Siow"), "radio /np license warning");
    assert(!np[0].text.includes("(verified)"), "radio /np must not claim verified license");
    await assertNoUserChat(pageA, "/radio");
    await shot(pageA, "radio-playing.png");

    const stop = await sendCommand(pageA, "/stop", 1, { label: "/stop radio" });
    assertEqual(stop[0].text, "Stopped playback, cleared the queue and left the voice channel.", "stop radio reply");
    await waitMusicState((s) => s.active === false, "radio session stopped");
    return "2 public stations listed (invalid entries filtered); Jazz FM Two live playback + unverified-license label";
  });

  // ============================================================ 9. errors

  await step(9, "Search and playback errors are posted as bot chat messages", async () => {
    const noResults = await sendCommand(pageA, "/search nonexistentxyz", 1, { label: "/search no results", timeout: 30000 });
    assertEqual(
      noResults[0].text,
      'No playable, properly licensed audio was found for "nonexistentxyz". Try another search, a direct audio URL, or /radio <station>.',
      "catalog no-results message"
    );

    const noRadio = await sendCommand(pageA, "/radio nomatch", 1, { label: "/radio no results", timeout: 30000 });
    assertEqual(
      noRadio[0].text,
      'No playable public radio stations were found for "nomatch". Try another station name or a direct audio URL with /play <URL>.',
      "radio no-results message"
    );

    // Search contexts are scoped per user + origin channel; Carol has not run a
    // search in this channel yet, so her numeric selection has no context.
    const noSearch = await sendCommand(pageC, "/play 9", 1, { label: "carol /play 9 without search" });
    assertEqual(
      noSearch[0].text,
      "There are no active search results for this channel. Run /search <text> first.",
      "no-search-context message"
    );
    // No bot session exists in the voice channel right now (Alice stopped the
    // radio session), so another member's /stop reports the no-session error.
    const noSession = await sendCommand(pageC, "/stop", 1, { label: "carol /stop without session" });
    assertEqual(
      noSession[0].text,
      "There is no active music session in that voice channel.",
      "no active session error message"
    );

    const searchAgain = await sendCommand(pageA, "/search moonlight", 1, { label: "/search moonlight (bad index)", timeout: 30000 });
    assert(searchAgain[0].text.includes("3 playable match(es)"), "search stored 3 results");
    const badIndex = await sendCommand(pageA, "/play 9", 1, { label: "/play 9 bad index" });
    assertEqual(badIndex[0].text, "Choose a result number between 1 and 3.", "out-of-range search result message");

    const missing = await sendCommand(pageA, `/play ${fx("/missing.ogg")}`, 2, { label: "404 audio", timeout: 30000 });
    assert(missing[0].text.startsWith("Loading: missing"), `404 loading: ${missing[0].text}`);
    assert(missing[1].text.startsWith("Could not play missing"), `404 failure prefix: ${missing[1].text}`);
    assert(missing[1].text.includes("The audio source was not found (404)."), `404 failure reason: ${missing[1].text}`);

    const notAudio = await sendCommand(pageA, `/play ${fx("/not-audio")}`, 2, { label: "wrong content type", timeout: 30000 });
    assert(notAudio[0].text.startsWith("Loading: not-audio"), `not-audio loading: ${notAudio[0].text}`);
    assert(notAudio[1].text.startsWith("Could not play not-audio"), `not-audio failure prefix: ${notAudio[1].text}`);
    assert(
      notAudio[1].text.includes("That URL did not return a supported audio stream or file."),
      `not-audio failure reason: ${notAudio[1].text}`
    );

    const ftp = await sendCommand(pageA, "/play ftp://example.com/song.ogg", 1, { label: "ftp scheme" });
    assertEqual(ftp[0].text, "That URL scheme is not supported. Use an https:// audio link.", "unsupported scheme error");

    const insecure = await sendCommand(pageA, "/play http://example.com/song.ogg", 1, { label: "plain http" });
    assertEqual(
      insecure[0].text,
      "Only HTTPS audio URLs are allowed by default. Plain HTTP requires the host to be allowlisted by the server owner.",
      "plain HTTP rejection"
    );

    const badVol = await sendCommand(pageA, "/volume 101", 1, { label: "/volume 101" });
    assertEqual(badVol[0].text, "Volume must be a whole number between 0 and 100.", "invalid volume error");
    const badRepeat = await sendCommand(pageA, "/repeat sometimes", 1, { label: "/repeat sometimes" });
    assertEqual(badRepeat[0].text, "Repeat mode must be off, one or all.", "invalid repeat mode error");
    const unknown = await sendCommand(pageA, "/dance", 1, { label: "/dance unknown" });
    assertEqual(
      unknown[0].text,
      "Unknown command: /dance. Type /help to see the available music commands.",
      "unknown command error"
    );

    const stop = await sendCommand(pageA, "/stop", 1, { label: "/stop failed session" });
    assertEqual(stop[0].text, "Stopped playback, cleared the queue and left the voice channel.", "stop failed session reply");
    await waitMusicState((s) => s.active === false, "session ended after failed tracks");
    await assertNoUserChat(pageA, "/errors");
    await assertNoUserChat(pageC, "/errors carol");
    await shot(pageA, "errors-as-bot-messages.png");
    await shot(pageA, "errors-all-bot-messages.png");
    return "no-results (catalog+radio), bad index, 404, wrong content-type, URL policy, parse errors, unknown command";
  });

  // ============================================================ 10. ordinary members

  await step(10, "Ordinary members (role member) can use every standard command", async () => {
    assertEqual(users.bob.role, "member", "Bob role");
    assertEqual(users.carol.role, "member", "Carol role");

    const joinedB = await sendCommand(pageB, "/join", 1, { label: "bob /join" });
    assertEqual(
      joinedB[0].text,
      `Joined voice channel "${VOICE}". Play something with /play <song or URL> or /radio <station>.`,
      "member /join reply"
    );
    await waitMusicState((s) => s.active === true && s.status === "idle", "bob /join creates idle session");

    const playB = await sendCommand(pageB, `/play ${fx("/TrackOne.ogg")}`, 2, { label: "bob /play TrackOne", timeout: 30000 });
    assert(playB[0].text.startsWith("Loading: TrackOne"), `bob loading: ${playB[0].text}`);
    assertEqual(playB[1].text, `Now playing: ${BRIEF.direct("TrackOne")}.`, "bob now playing");

    const addC1 = await sendCommand(pageC, `/play ${fx("/TrackTwo.ogg")}`, 1, { label: "carol queue TrackTwo" });
    assertEqual(addC1[0].text, `Added to queue (#1): ${BRIEF.direct("TrackTwo")}.`, "carol queue TrackTwo");
    const addC2 = await sendCommand(pageC, `/play ${fx("/TrackThree.ogg")}`, 1, { label: "carol queue TrackThree" });
    assertEqual(addC2[0].text, `Added to queue (#2): ${BRIEF.direct("TrackThree")}.`, "carol queue TrackThree");

    const qB = await sendCommand(pageB, "/queue", 1, { label: "bob /queue" });
    assert(qB[0].text.startsWith("Queue (2 waiting)"), "bob sees shared queue");
    assert(qB[0].text.includes(`Current: ${BRIEF.direct("TrackOne")}`), "bob queue current");
    assert(qB[0].text.includes(`1. ${BRIEF.direct("TrackTwo")}`), "bob queue item 1");
    assert(qB[0].text.includes(`2. ${BRIEF.direct("TrackThree")}`), "bob queue item 2");
    await shot(pageB, "members-queue.png");

    const rmC = await sendCommand(pageC, "/remove 2", 1, { label: "carol /remove 2" });
    assertEqual(rmC[0].text, `Removed from queue: ${BRIEF.direct("TrackThree")}.`, "carol remove TrackThree");
    const clearB = await sendCommand(pageB, "/clear", 1, { label: "bob /clear" });
    assertEqual(clearB[0].text, "Cleared 1 queued track(s).", "bob clear 1 queued track");
    const readdC = await sendCommand(pageC, `/play ${fx("/TrackThree.ogg")}`, 1, { label: "carol re-queue TrackThree" });
    assertEqual(readdC[0].text, `Added to queue (#1): ${BRIEF.direct("TrackThree")}.`, "carol re-queue TrackThree");

    const repB = await sendCommand(pageB, "/repeat all", 1, { label: "bob /repeat all" });
    assertEqual(repB[0].text, "Repeat mode set to all.", "bob repeat all");
    await waitMusicState((s) => s.repeat === "all", "repeat all set by Bob");
    const repC = await sendCommand(pageC, "/repeat off", 1, { label: "carol /repeat off" });
    assertEqual(repC[0].text, "Repeat mode set to off.", "carol repeat off");
    await waitMusicState((s) => s.repeat === "off", "repeat off set by Carol");

    const shB = await sendCommand(pageB, "/shuffle", 1, { label: "bob /shuffle" });
    assertEqual(shB[0].text, "Shuffle is now on.", "bob shuffle on");
    await waitMusicState((s) => s.shuffle === true, "shuffle on set by Bob");
    const shC = await sendCommand(pageC, "/shuffle off", 1, { label: "carol /shuffle off" });
    assertEqual(shC[0].text, "Shuffle is now off.", "carol shuffle off");
    await waitMusicState((s) => s.shuffle === false, "shuffle off set by Carol");

    const volB = await sendCommand(pageB, "/volume 45", 1, { label: "bob /volume 45" });
    assertEqual(volB[0].text, "Volume set to 45%.", "bob volume 45");
    await waitMusicState((s) => s.volume === 45, "volume 45 set by Bob");

    const pauseB = await sendCommand(pageB, "/pause", 1, { label: "bob /pause" });
    assertEqual(pauseB[0].text, "Paused: TrackOne. Use /resume to continue.", "bob pause");
    await waitMusicState((s) => s.status === "paused", "paused by Bob");
    const resumeC = await sendCommand(pageC, "/resume", 1, { label: "carol /resume" });
    assertEqual(resumeC[0].text, "Resumed: TrackOne.", "carol resume");
    await waitMusicState((s) => s.status === "playing", "resumed by Carol");

    const npC = await sendCommand(pageC, "/np", 1, { label: "carol /np" });
    assertEqual(
      npC[0].text,
      `Now playing: ${BRIEF.direct("TrackOne")}\nStatus: playing · Volume: 45% · Queue: 1`,
      "carol /np shared state"
    );

    const skipB = await sendCommand(pageB, "/skip", 2, { label: "bob /skip", timeout: 30000 });
    assertEqual(skipB[0].text, "Skipped: TrackOne.", "bob skip reply");
    assertEqual(skipB[1].text, `Now playing: ${BRIEF.direct("TrackThree")}.`, "bob skip advance reply");
    await waitMusicState((s) => s.current_track?.title === "TrackThree" && s.queue.length === 0, "TrackThree playing after Bob skip");

    const stopC = await sendCommand(pageC, "/stop", 1, { label: "carol /stop" });
    assertEqual(stopC[0].text, "Stopped playback, cleared the queue and left the voice channel.", "carol stop");
    await waitMusicState((s) => s.active === false, "session stopped by Carol");

    const joinAgainB = await sendCommand(pageB, "/join", 1, { label: "bob /join again" });
    assert(joinAgainB[0].text.startsWith(`Joined voice channel "${VOICE}"`), "bob join again");
    await waitMusicState((s) => s.active === true && s.status === "idle", "idle session after second Bob /join");
    const leaveC = await sendCommand(pageC, "/leave", 1, { label: "carol /leave" });
    assertEqual(leaveC[0].text, "Left the voice channel and stopped playback.", "carol leave");
    await waitMusicState((s) => s.active === false, "session ended by Carol /leave");
    await assertNoUserChat(pageB, "members bob");
    await assertNoUserChat(pageC, "members carol");
    return "Bob & Carol (member) ran join/play/queue/remove/clear/repeat/shuffle/volume/pause/resume/np/skip/stop/leave";
  });

  // ============================================================ 11. Persian RTL / English LTR

  await step(11, "Persian RTL and English LTR command responses with Persian digit input", async () => {
    await setMainLanguage(pageB, "fa");
    assertEqual(await pageB.evaluate(() => document.documentElement.lang), "fa", "Bob UI lang fa");
    assertEqual(await pageB.evaluate(() => document.documentElement.dir), "rtl", "Bob UI dir rtl");

    const faHelpReplies = await sendCommand(pageB, "/help", 1, { label: "fa /help" });
    const faHelp = faHelpReplies[0];
    assert(faHelp.text.startsWith("دستورهای Siow Music"), `FA help first line: ${faHelp.text.slice(0, 60)}`);
    for (const needle of [
      "/play <نام آهنگ، خواننده یا نشانی>",
      "/radio <نام ایستگاه یا عبارت>",
      "/volume <۰ تا ۱۰۰>",
      "مالکیت عمومی",
      "CC BY",
    ]) {
      assert(faHelp.text.includes(needle), `FA help must include ${needle}`);
    }
    assert(/[\u0600-\u06FF]/.test(faHelp.text), "FA help contains Persian characters");
    assertEqual(faHelp.dirAttr, "auto", "FA bot message dir=auto");
    assertEqual(faHelp.computedDir, "rtl", "FA bot message renders RTL");
    await shot(pageB, "fa-help-rtl.png");

    const faSearchReplies = await sendCommand(pageB, "/search moonlight", 1, { label: "fa /search moonlight", timeout: 30000 });
    const faSearch = faSearchReplies[0];
    assert(
      faSearch.text.startsWith("نتیجه‌های جست‌وجو برای «moonlight» — 3 مورد قابل‌پخش."),
      `FA search header: ${faSearch.text.split("\n")[0]}`
    );
    assert(faSearch.text.includes("1. Alpha Song — Artist A · 3:05"), "FA search keeps track title/duration");
    assert(faSearch.text.includes("2. Gamma Song — Artist C · 2:10"), "FA search result 2");
    assert(faSearch.text.includes("3. Beta Song — Artist B · 2:00"), "FA search result 3");
    assert(faSearch.text.includes("منبع: Internet Archive"), "FA provider label");
    assert(faSearch.text.includes("مجوز: CC BY 4.0 (تأییدشده)"), "FA verified license label");
    assert(faSearch.text.includes("مجوز: CC BY-SA 4.0 (تأییدشده)"), "FA Commons license label");
    assert(faSearch.text.includes("قابل پخش: بله"), "FA playable label");
    assertEqual(faSearch.computedDir, "rtl", "FA search renders RTL");
    await shot(pageB, "fa-search-rtl.png");

    // Persian digit "۲" selects result 2 (Gamma Song) and responds in Persian.
    const faPlay = await sendCommand(pageB, "/play ۲", 2, { label: "fa /play ۲", timeout: 30000 });
    assert(faPlay[0].text.startsWith("در حال بارگذاری: Gamma Song — Artist C — 2:10"), `FA loading: ${faPlay[0].text}`);
    assert(faPlay[0].text.includes("منبع: Wikimedia Commons"), "FA loading provider");
    assert(faPlay[0].text.includes("مجوز: CC BY-SA 4.0"), `FA loading license: ${JSON.stringify(faPlay[0].text)}`);
    assert(!faPlay[0].text.includes("(تأییدشده)"), "FA loading track brief is not a search line");
    assert(faPlay[1].text.startsWith("در حال پخش: Gamma Song — Artist C — 2:10"), `FA now playing: ${faPlay[1].text}`);
    assert(faPlay[1].text.includes("منبع: Wikimedia Commons"), "FA now playing provider");
    assert(faPlay[1].text.includes("مجوز: CC BY-SA 4.0"), "FA now playing license");
    assertEqual(faPlay[1].computedDir, "rtl", "FA now playing renders RTL");
    await waitMusicState(
      (s) => s.active === true && s.status === "playing" && s.current_track?.title === "Gamma Song",
      "Gamma Song playing from Persian-digit selection"
    );

    const faStop = await sendCommand(pageB, "/stop", 1, { label: "fa /stop" });
    assertEqual(faStop[0].text, "پخش متوقف شد، صف پاک شد و از کانال ویس خارج شدم.", "FA stop reply");
    assertEqual(faStop[0].computedDir, "rtl", "FA stop renders RTL");
    await waitMusicState((s) => s.active === false, "session stopped via FA command");

    // Switch Bob back to English and confirm LTR responses remain intact.
    await setMainLanguage(pageB, "en");
    assertEqual(await pageB.evaluate(() => document.documentElement.lang), "en", "Bob UI lang back to en");
    assertEqual(await pageB.evaluate(() => document.documentElement.dir), "ltr", "Bob UI dir back to ltr");
    const enHelpReplies = await sendCommand(pageB, "/help", 1, { label: "en /help after fa" });
    assert(enHelpReplies[0].text.startsWith("Siow Music commands"), "EN help after switching back");
    assertEqual(enHelpReplies[0].computedDir, "ltr", "EN help renders LTR again");
    await shot(pageB, "en-restored-ltr.png");
    return "FA help/search/loading/nowplaying/stop RTL (incl. Persian digit ۲); EN LTR restored";
  });

  // ============================================================ 12. multi-client sync

  await step(12, "Multiple clients receive synchronized playback and queue updates", async () => {
    const observe = async (sender, text, expected, label) => {
      const before = await snapshotBotCounts(allPages);
      const replies = await sendCommand(sender, text, expected, { label, timeout: 30000 });
      await waitAllNewBotMessages(allPages, before, expected, replies, label);
      return replies;
    };

    const vol = await observe(pageA, "/volume 80", 1, "sync /volume 80");
    assertEqual(vol[0].text, "Volume set to 80%.", "sync volume reply");

    const playOne = await observe(pageA, `/play ${fx("/TrackOne.ogg")}`, 2, "sync /play TrackOne");
    assert(playOne[0].text.startsWith("Loading: TrackOne"), "sync loading reply");
    assertEqual(playOne[1].text, `Now playing: ${BRIEF.direct("TrackOne")}.`, "sync now playing reply");
    let st = await waitMusicState(
      (s) =>
        s.active === true &&
        s.status === "playing" &&
        s.current_track?.title === "TrackOne" &&
        s.queue.length === 0 &&
        s.volume === 80,
      "TrackOne playing at volume 80"
    );
    await waitFor(
      async () => {
        const s = await getMusicState();
        return s.listeners === 3 ? s : false;
      },
      "all three joined members connected as listeners of the bot",
      15000,
      200
    );

    const queueTwo = await observe(pageB, `/play ${fx("/TrackTwo.ogg")}`, 1, "sync Bob queues TrackTwo");
    assertEqual(queueTwo[0].text, `Added to queue (#1): ${BRIEF.direct("TrackTwo")}.`, "sync queue add reply");
    st = await waitMusicState(
      (s) => s.current_track?.title === "TrackOne" && s.queue.length === 1 && s.queue[0]?.title === "TrackTwo",
      "queued TrackTwo visible on server state"
    );

    const queueView = await observe(pageC, "/queue", 1, "sync Carol /queue");
    const expectedQueue = [
      "Queue (1 waiting) — volume 80% · shuffle off · repeat off",
      `Current: ${BRIEF.direct("TrackOne")}`,
      `1. ${BRIEF.direct("TrackTwo")}`,
    ].join("\n");
    assertEqual(queueView[0].text, expectedQueue, "synced /queue reply");

    const pause = await observe(pageB, "/pause", 1, "sync Bob /pause");
    assertEqual(pause[0].text, "Paused: TrackOne. Use /resume to continue.", "sync pause reply");
    await waitMusicState((s) => s.status === "paused", "shared paused state");

    const npPaused = await observe(pageA, "/np", 1, "sync Alice /np while paused");
    assert(npPaused[0].text.includes("Status: paused"), "paused np on Alice");
    assert(npPaused[0].text.includes("Queue: 1"), "paused queue 1");

    const resume = await observe(pageA, "/resume", 1, "sync Alice /resume");
    assertEqual(resume[0].text, "Resumed: TrackOne.", "sync resume reply");
    await waitMusicState((s) => s.status === "playing", "shared resumed state");

    const npPlaying = await observe(pageC, "/np", 1, "sync Carol /np playing");
    assertEqual(
      npPlaying[0].text,
      `Now playing: ${BRIEF.direct("TrackOne")}\nStatus: playing · Volume: 80% · Queue: 1`,
      "synced now playing view"
    );
    await assertNoUserChat(pageA, "sync alice");
    await assertNoUserChat(pageB, "sync bob");
    await assertNoUserChat(pageC, "sync carol");
    await shot(pageA, "sync-alice.png");
    await shot(pageB, "sync-bob.png");
    await shot(pageC, "sync-carol.png");
    statsReport.syncState = {
      current: "TrackOne",
      queue: ["TrackTwo"],
      volume: 80,
      status: "playing",
      listeners: 3,
    };
    return "3 clients observed identical replies for volume/play/queue/pause/resume/np; server state synced";
  });

  // ============================================================ 13. real audio

  await step(13, "Actual WebRTC Opus audio frames are received and decoded on every client", async () => {
    const st = await waitMusicState(
      (s) => s.active === true && s.status === "playing" && s.current_track?.title === "TrackOne",
      "TrackOne still playing before audio probe"
    );
    assertEqual(st.queue.length, 1, "TrackTwo still waiting during probe");

    const probes = {};
    for (const [label, page] of [
      ["alice", pageA],
      ["bob", pageB],
      ["carol", pageC],
    ]) {
      const probe = await botAudioProbe(page, 1600);
      assertRealAudio(probe, label);
      assertEqual(probe.key, "mic-siow-music-bot", `${label}: bot audio element key`);
      assertEqual(probe.paused, false, `${label}: bot audio element is playing`);
      assertEqual(probe.muted, false, `${label}: bot audio element is not muted`);
      probes[label] = probe;
    }
    statsReport.audioProbes = probes;
    await shot(pageA, "webrtc-audio-alice.png");

    // Voice room UI stays synchronized while the real audio flows: Bob opens
    // the voice channel and sees the bot tile as Playing plus all listeners.
    await openVoiceChannel(pageB, VOICE);
    const tile = await waitBotTile(pageB, "Playing", 15000);
    assert(tile.text.includes("Siow Music"), `voice sync bot tile: ${tile.text}`);
    assertEqual(tile.botBadge, "Music bot", "voice sync bot badge");
    assert(tile.chipClass.includes("is-playing"), "voice sync bot chip is-playing");
    await waitFor(
      async () => {
        const tiles = await pageB.evaluate(() =>
          Array.from(document.querySelectorAll(".voice-member-tile")).map((t) => (t.textContent ?? "").replace(/\s+/g, " ").trim())
        );
        return ["Alice", "Bob", "Carol", "Siow Music"].every((name) => tiles.some((t) => t.includes(name))) ? tiles : false;
      },
      "Bob sees all members + playing bot tile in voice room",
      10000,
      150
    );
    await shot(pageB, "voice-room-sync-playing.png");
    await openTextChannel(pageB, CHAT);
    await waitFor(async () => (await countBotMessages(pageB)) > 0, "Bob chat reloaded", 10000, 100);

    // Cleanly stop and confirm the final stop reply reaches every client.
    const beforeStop = await snapshotBotCounts(allPages);
    const stop = await sendCommand(pageA, "/stop", 1, { label: "final /stop" });
    assertEqual(stop[0].text, "Stopped playback, cleared the queue and left the voice channel.", "final stop reply");
    await waitAllNewBotMessages(allPages, beforeStop, 1, stop, "final /stop sync");
    await waitMusicState((s) => s.active === false, "final session ended");

    const summary = {};
    for (const [label, p] of Object.entries(probes)) {
      summary[label] = {
        packetsDelta: p.after.inbound.packets - p.before.inbound.packets,
        bytesDelta: p.after.inbound.bytes - p.before.inbound.bytes,
        energyDelta: Number((p.after.inbound.energy - p.before.inbound.energy).toFixed(4)),
        codec: p.after.codec?.mimeType,
        analyserPeak: Number(p.analyser.peak.toFixed(4)),
        rms: Number(p.analyser.rms.toFixed(5)),
        activeFrames: p.analyser.activeFrames,
      };
    }
    return summary;
  });

  // ---------------------------------------------------------- final persistence audit

  await step("audit", "Persisted history & UI audit: bot-only messages, no user commands, no duplicates", async () => {
    const stored = await fetchAllChatMessages(ownerToken);
    assert(stored.length > 40, `expected substantial bot reply history, got ${stored.length}`);
    for (const m of stored) {
      assertEqual(m.user?.id, MUSIC_BOT_ID, `stored message author must be the music bot (message ${m.id}): ${JSON.stringify(m.user)}`);
      assertEqual(m.user?.username, MUSIC_BOT_USERNAME, "bot username");
      assertEqual(m.user?.display_name, "Siow Music", "bot display name");
      const content = m.content ?? "";
      assert(!content.startsWith("/"), `no stored message may be a slash command: ${content.slice(0, 80)}`);
      assert(content.length > 0, "stored bot reply must not be empty");
    }
    const contents = stored.map((m) => m.content ?? "");
    const mustContain = [
      "Siow Music commands",
      "دستورهای Siow Music",
      'Search results for "moonlight"',
      "Now playing: Solo Dawn",
      "Added to queue (#1): Gamma Song",
      "Now playing: DirectTone",
      "Queue (3 waiting)",
      "Paused: DirectTone",
      "Skipped: TrackOne",
      "Repeat mode set to one",
      "Cleared 2 queued track(s).",
      "Radio stations for \"jazz\"",
      "Now playing: Jazz FM Two",
      "Could not play missing",
      "That URL did not return a supported audio stream or file.",
      "Unknown command: /dance.",
      "Joined voice channel \"music-room\"",
      "Left the voice channel and stopped playback.",
      "در حال پخش: Gamma Song",
      "Volume set to 80%.",
      "Stopped playback, cleared the queue and left the voice channel.",
    ];
    for (const needle of mustContain) {
      assert(contents.some((c) => c.includes(needle)), `persisted history should contain: ${needle}`);
    }
    const pausedTrackOne = contents.filter((c) => c.startsWith("Paused: TrackOne")).length;
    assertEqual(pausedTrackOne, 2, "paused TrackOne reply persisted exactly twice (member scenario + sync scenario)");
    const stopCount = contents.filter((c) => c === "Stopped playback, cleared the queue and left the voice channel.").length;
    assert(stopCount >= 5, `stop replies persisted once each (${stopCount})`);

    // Every page's current chat view contains only bot-authored messages and an
    // empty composer; raw command text never appears as an ordinary message.
    for (const [label, page] of Object.entries(allPages)) {
      await assertNoUserChat(page, `final audit ${label}`);
      assertEqual(await page.locator(".composer-input").inputValue(), "", `${label} composer empty`);
      const botCount = await countBotMessages(page);
      assert(botCount > 0, `${label} has bot messages rendered`);
    }
    statsReport.historyAudit = {
      storedMessages: stored.length,
      allBotAuthored: true,
      noSlashCommandsStored: true,
      pausedTrackOneReplies: pausedTrackOne,
      stopReplies: stopCount,
      botMessageId: MUSIC_BOT_ID,
    };
    return `${stored.length} persisted replies, all authored by Siow Music; no command leaked as user chat`;
  });

  statsReport.passed = true;
  console.log("\nALL 13 MUSIC COMMAND E2E SCENARIOS PASSED");
} catch (e) {
  statsReport.passed = false;
  statsReport.failure = e.message;
  statsReport.failedStep = currentStepName;
  process.exitCode = 1;
  console.error("MUSIC COMMAND E2E FAILED:", e.message);
} finally {
  try {
    if (browser) await browser.close();
  } catch {
    // ignore
  }
  try {
    if (server) await server.stop();
  } catch {
    // ignore
  }
  try {
    if (web) await web.close();
  } catch {
    // ignore
  }
  try {
    if (fixtures) await fixtures.close();
  } catch {
    // ignore
  }
  if (dataDir) {
    try {
      if (process.exitCode !== 1) fs.rmSync(dataDir, { recursive: true, force: true });
      else statsReport.dataDirKeptForDebug = dataDir;
    } catch {
      // ignore
    }
  }
  try {
    const scenarioResults = results.filter((r) => typeof r.id === "number" && r.id >= 1 && r.id <= 13);
    for (let id = 1; id <= 13; id++) {
      if (!scenarioResults.some((r) => r.id === id)) {
        scenarioResults.push({ id, name: `scenario ${id}`, ok: false, skipped: true, error: "not run: earlier step failed" });
      }
    }
    scenarioResults.sort((a, b) => a.id - b.id);
    const counts = {
      total: 13,
      passed: scenarioResults.filter((r) => r.ok).length,
      failed: scenarioResults.filter((r) => !r.ok).length,
    };
    statsReport.scenarios = { counts, results: scenarioResults };
    if (fixtures) {
      const byPath = {};
      for (const r of fixtures.requests) {
        const key = r.path.startsWith("/ia/metadata/")
          ? "/ia/metadata/*"
          : r.path.startsWith("/ia/download/")
            ? "/ia/download/*"
            : r.path;
        byPath[key] = (byPath[key] ?? 0) + 1;
      }
      statsReport.fixtureRequests = {
        total: fixtures.requests.length,
        byPath,
        paths: [...new Set(fixtures.requests.map((r) => r.path))],
      };
    }
    statsReport.screenshots = screenshots;
    statsReport.when = new Date().toISOString();
    fs.writeFileSync(
      path.join(ART, "music-commands-report.json"),
      JSON.stringify(
        {
          results,
          stats: statsReport,
          scenarios: scenarioResults,
          counts,
          screenshots,
          when: statsReport.when,
        },
        null,
        2
      )
    );
    fs.writeFileSync(path.join(ART, "music-commands-console.log"), logs.join("\n"));
    console.log(`\nSCENARIO RESULTS: ${counts.passed}/${counts.total} passed, ${counts.failed} failed`);
  } catch (e) {
    console.error("could not write report:", e.message);
  }
  // Give spawned child processes a moment to exit cleanly on Windows.
  setTimeout(() => process.exit(process.exitCode ?? 0), 250);
}
