// Shared helpers for e2e/emoji_gif.e2e.mjs.
import fs from "node:fs";
import path from "node:path";
import {
  ROOT,
  sleep,
  assert,
  assertEqual,
  apiJson,
  waitFor,
  switchToEnglish,
  newLoggedPage,
} from "../lib.mjs";

export const TEST_SERVER_EXE = path.join(
  ROOT,
  "src-tauri",
  "target",
  "debug",
  "examples",
  "emoji_gif_test_server.exe"
);
export const ART = path.join(ROOT, "e2e", "artifacts", "emoji-gif");

let dictCache = null;
function loadDict() {
  if (dictCache) return dictCache;
  const parseFile = (file) => {
    const src = fs.readFileSync(path.join(ROOT, "src", "i18n", file), "utf8");
    const parse = (block) => {
      const map = {};
      const re = /^\s*"((?:[^"\\]|\\.)*)":\s*"((?:[^"\\]|\\.)*)"/gm;
      let m;
      while ((m = re.exec(block))) {
        map[JSON.parse('"' + m[1] + '"')] = JSON.parse('"' + m[2] + '"');
      }
      return map;
    };
    // Supports both dictionaries.ts (en/fa) and hostDictionary.ts (hostEn/hostFa).
    const decls = [...src.matchAll(/^export const (\w+)\s*:/gm)];
    const enDecl = decls.find((d) => /^(host)?en$/i.test(d[1]));
    const faDecl = decls.find((d) => /^(host)?fa$/i.test(d[1]));
    if (!enDecl || !faDecl || faDecl.index < enDecl.index) {
      throw new Error(`could not split en/fa dictionaries in ${file}`);
    }
    return {
      en: parse(src.slice(enDecl.index, faDecl.index)),
      fa: parse(src.slice(faDecl.index)),
    };
  };
  const base = parseFile("dictionaries.ts");
  const host = parseFile("hostDictionary.ts");
  dictCache = {
    en: { ...base.en, ...host.en },
    fa: { ...base.fa, ...host.fa },
  };
  return dictCache;
}

/** Authoritative UI string from src/i18n/dictionaries.ts. */
export function dictValue(lang, key) {
  const v = loadDict()[lang]?.[key];
  if (typeof v !== "string") throw new Error(`missing dictionary key ${lang}:${key}`);
  return v;
}

export function fillTemplate(template, vars = {}) {
  let out = template;
  for (const [k, v] of Object.entries(vars)) {
    out = out.split(`{${k}}`).join(String(v));
  }
  return out;
}

export const SEL = {
  channel: (name) => `.sidebar .channel:has(.channel-name:text-is("${name}"))`,
  addressInput: 'input[placeholder="chat.example.com or https://chat.example.com:8787"]',
  loginUser: 'form.auth-form input[autocomplete="username"]',
  loginPass: 'form.auth-form input[autocomplete="current-password"]',
  submit: 'form.auth-form button[type="submit"]',
  picker: ".emoji-center-pop",
  composerInput: ".composer-input",
  composerSend: ".composer-send",
};

export function attachTracking(page, label, tracker) {
  page.on("request", (req) => {
    tracker.requests.push({ label, method: req.method(), url: req.url() });
  });
  page.on("websocket", (ws) => {
    tracker.wsUrls.push({ label, url: ws.url() });
    const push = (dir) => (ev) => {
      const payload = typeof ev.payload === "string" ? ev.payload : Buffer.from(ev.payload).toString("utf8");
      tracker.ws.push({ label, dir, payload });
    };
    ws.on("framereceived", push("in"));
    ws.on("framesent", push("out"));
  });
  return page;
}

export async function newTrackedPage(context, label, tracker, logs) {
  const page = await newLoggedPage(context, label, logs);
  attachTracking(page, label, tracker);
  return page;
}

export async function waitOnline(page, timeout = 30000) {
  await page.locator(".app-shell").waitFor({ timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector(".conn-banner"), null, { timeout });
  await page.locator(".sidebar .channel-name").first().waitFor({ timeout });
}

export async function loginViaUi(page, { webUrl, baseUrl, user }) {
  await page.goto(webUrl, { waitUntil: "domcontentloaded" });
  await page.locator(".welcome-title").waitFor({ timeout: 15000 });
  await switchToEnglish(page);
  await page.waitForFunction(() => document.documentElement.lang === "en" && document.documentElement.dir === "ltr");
  await page.getByRole("button", { name: "Connect to a server" }).click();
  await page.locator(".connect-inner").waitFor({ timeout: 10000 });
  await page.locator(SEL.addressInput).fill(baseUrl);
  await page.locator(SEL.loginUser).fill(user.username);
  await page.locator(SEL.loginPass).fill(user.password);
  await page.locator(SEL.submit).click();
  await page.locator(".app-shell").waitFor({ timeout: 15000 });
  await waitOnline(page);
}

export async function openChannel(page, name, timeout = 15000) {
  await page.locator(SEL.channel(name)).click();
  await page.waitForFunction(
    (n) => {
      const h = document.querySelector(".chat-head h2");
      if (!h || h.textContent?.trim() !== n) return false;
      if (document.querySelector(".chat-state")) return false;
      return Boolean(document.querySelector(".chat-empty") || document.querySelector(".msg"));
    },
    name,
    { timeout }
  );
}

export async function reloadOnline(page) {
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitOnline(page);
}

// ------------------------------------------------------------------ API helpers

export async function apiChannels(base, token) {
  const res = await apiJson(base, "/api/channels", { token });
  assertEqual(res.status, 200, `list channels: ${res.text}`);
  assert(Array.isArray(res.json), "channels response is array");
  return res.json;
}

export async function apiMessages(base, token, channelId, limit = 100) {
  const res = await apiJson(
    base,
    `/api/channels/${encodeURIComponent(channelId)}/messages?limit=${limit}`,
    { token }
  );
  assertEqual(res.status, 200, `list messages: ${res.text}`);
  assert(Array.isArray(res.json), "messages response is array");
  return res.json;
}

export async function currentMaxMessageId(base, token, channelId) {
  const list = await apiMessages(base, token, channelId, 100);
  return list.reduce((max, m) => Math.max(max, Number(m.id) || 0), 0);
}

export async function waitNewMessage(base, token, channelId, afterId, predicate = () => true, timeout = 12000) {
  let found = null;
  await waitFor(
    async () => {
      const list = await apiMessages(base, token, channelId, 100);
      const candidates = list
        .filter((m) => Number(m.id) > afterId && predicate(m))
        .sort((a, b) => Number(b.id) - Number(a.id));
      if (candidates.length > 0) {
        found = candidates[0];
        return true;
      }
      return false;
    },
    `new message after id ${afterId}`,
    timeout,
    150
  );
  return found;
}

export async function apiRegister(base, ownerToken, user) {
  const invite = await apiJson(base, "/api/invites", { method: "POST", token: ownerToken });
  assert(
    invite.status === 200 || invite.status === 201,
    `invite creation failed: ${invite.status} ${invite.text}`
  );
  const res = await apiJson(base, "/api/auth/register", {
    method: "POST",
    body: {
      invite_code: invite.json.code,
      username: user.username,
      display_name: user.display,
      password: user.password,
    },
  });
  assert(res.status >= 200 && res.status < 300, `register ${user.username} failed: ${res.status} ${res.text}`);
  assert(res.json && res.json.token, `register ${user.username} returned token`);
  return res.json;
}

export async function apiUploadEmoji(base, token, { name, shortcode, buffer, filename, mimeType }) {
  const form = new FormData();
  form.append("name", name);
  form.append("shortcode", shortcode);
  form.append("file", new Blob([buffer], { type: mimeType }), filename);
  const res = await fetch(base + "/api/emojis", {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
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

export async function apiDeleteEmoji(base, token, id) {
  return apiJson(base, `/api/emojis/${encodeURIComponent(id)}`, { method: "DELETE", token });
}

export async function apiStorage(base, token) {
  return apiJson(base, "/api/storage", { token });
}

// ------------------------------------------------------------- Modal/admin helpers

export async function closeModal(page) {
  const backdrop = page.locator(".modal-backdrop");
  if ((await backdrop.count()) > 0) {
    await backdrop.locator(".modal-head .modal-head-extra > button.icon-btn:last-child").click();
    await page.waitForFunction(() => !document.querySelector(".modal-backdrop"));
  }
}

export async function openAdminEmojis(page, lang = "en") {
  if ((await page.locator(".modal-backdrop").count()) === 0) {
    await page.locator(`.sidebar-bottom button[aria-label="${dictValue(lang, "main.admin")}"]`).click();
    await page.locator(".modal-backdrop .modal").waitFor({ timeout: 10000 });
  }
  await page
    .locator(".modal-backdrop .modal")
    .getByRole("tab", { name: dictValue(lang, "admin.tabEmojis"), exact: true })
    .click();
  await page.locator("[data-emoji-admin]").waitFor({ timeout: 10000 });
  await page.waitForFunction(
    () => {
      const root = document.querySelector("[data-emoji-admin]");
      if (!root) return false;
      return Boolean(root.querySelector("[data-emoji-list], .admin-empty"));
    },
    null,
    { timeout: 10000 }
  );
}

export async function openSettings(page, lang = "en") {
  await page.locator(`.sidebar-bottom button[aria-label="${dictValue(lang, "main.settings")}"]`).click();
  await page.locator(".modal-backdrop .modal").waitFor({ timeout: 10000 });
}

export function adminRowById(page, id) {
  return page.locator(`[data-emoji-admin-row="${id}"]`);
}

export async function adminClearUpload(page) {
  const clearBtn = page.locator("[data-emoji-upload-form] .emoji-admin-upload-actions button.btn-ghost");
  if ((await clearBtn.count()) > 0) await clearBtn.click();
  await page.waitForFunction(() => {
    const n = document.querySelector("[data-emoji-name-input]");
    const s = document.querySelector("[data-emoji-shortcode-input]");
    return n && s && n.value === "" && s.value === "";
  });
}

/**
 * Fill + submit the upload form. `expect` is "row" or "error".
 * For "row", waits until a row for `shortcode` with an id not in `existingIds`
 * appears; for "error", waits for [data-emoji-upload-error].
 */
export async function adminUpload(page, { file, name, shortcode, expect = "row", existingIds = [] }) {
  await adminClearUpload(page);
  await page.locator("[data-emoji-upload-input]").setInputFiles(file);
  await page.locator("[data-emoji-name-input]").fill(name);
  await page.locator("[data-emoji-shortcode-input]").fill(shortcode);
  await page.locator("[data-emoji-upload-submit]").click();
  if (expect === "error") {
    const err = page.locator("[data-emoji-upload-error]");
    await err.waitFor({ timeout: 10000 });
    return (await err.innerText()).trim();
  }
  let id = null;
  await waitFor(
    async () => {
      const rows = page.locator(`[data-emoji-admin-row][data-emoji-shortcode="${shortcode}"]`);
      const n = await rows.count();
      for (let i = 0; i < n; i++) {
        const rid = await rows.nth(i).getAttribute("data-emoji-admin-row");
        if (rid && !existingIds.includes(rid)) {
          id = rid;
          return true;
        }
      }
      const err = page.locator("[data-emoji-upload-error]");
      if ((await err.count()) > 0) {
        throw new Error(`upload failed: ${(await err.innerText()).trim()}`);
      }
      return false;
    },
    `uploaded row :${shortcode}:`,
    12000,
    120
  );
  return id;
}

export async function adminRename(page, id, { name, shortcode }) {
  const row = adminRowById(page, id);
  await row.locator("[data-emoji-edit]").click();
  await row.locator("[data-emoji-edit-name]").fill(name);
  await row.locator("[data-emoji-edit-shortcode]").fill(shortcode);
  await row.locator("[data-emoji-save]").click();
  await waitFor(
    async () => {
      if ((await adminRowById(page, id).count()) === 0) return false;
      if ((await adminRowById(page, id).locator("[data-emoji-edit-error]").count()) > 0) {
        throw new Error(
          `rename failed: ${(await adminRowById(page, id).locator("[data-emoji-edit-error]").innerText()).trim()}`
        );
      }
      const r = adminRowById(page, id);
      return (
        (await r.getAttribute("data-emoji-shortcode")) === shortcode &&
        (await r.locator("[data-emoji-edit-name]").count()) === 0
      );
    },
    `rename emoji ${id}`,
    10000,
    120
  );
}

export async function adminToggle(page, id, expectEnabled) {
  const row = adminRowById(page, id);
  await row.locator("[data-emoji-toggle]").click();
  await waitFor(
    async () => (await adminRowById(page, id).getAttribute("data-emoji-enabled")) === String(expectEnabled),
    `toggle emoji ${id} to ${expectEnabled}`,
    10000,
    120
  );
}

export async function adminDelete(page, id) {
  const row = adminRowById(page, id);
  await row.locator("[data-emoji-delete]").click();
  await row.locator("[role='alertdialog']").waitFor({ timeout: 5000 });
  await row.locator("[data-emoji-delete-confirm]").click();
  await waitFor(async () => (await adminRowById(page, id).count()) === 0, `delete emoji ${id}`, 10000, 120);
}

// ---------------------------------------------------------------- Picker helpers

export async function openEmojiPicker(page) {
  if ((await page.locator(SEL.picker).count()) === 0) {
    await page.locator(".composer-emoji-btn").click();
  }
  await page.locator(SEL.picker).waitFor({ timeout: 8000 });
  await page.locator("[data-emoji-tab='emoji']").waitFor({ timeout: 5000 });
  return page.locator(SEL.picker);
}

export async function openGifPicker(page) {
  if ((await page.locator(SEL.picker).count()) === 0) {
    await page.locator(".composer-gif-btn").click();
  } else if ((await page.locator(".gif-panel").count()) === 0) {
    await pickerTab(page, "gif");
  }
  await page.locator(SEL.picker).waitFor({ timeout: 8000 });
  await page.locator(".gif-panel").waitFor({ timeout: 5000 });
  return page.locator(SEL.picker);
}

export async function closePicker(page) {
  const pop = page.locator(SEL.picker);
  if ((await pop.count()) > 0) {
    await pop.locator(".emoji-center-close").click();
    await page.waitForFunction(() => !document.querySelector(".emoji-center-pop"));
  }
}

export async function pickerTab(page, tab) {
  await page.locator(`${SEL.picker} [data-emoji-tab="${tab}"]`).click();
}

export async function setComposerText(page, text) {
  await page.locator(SEL.composerInput).fill(text);
}

export async function clickSend(page) {
  const btn = page.locator(SEL.composerSend);
  await btn.waitFor({ state: "visible" });
  await waitFor(async () => !(await btn.isDisabled()), "send button enabled", 5000, 80);
  await btn.click();
}

export async function sendTextMessage(page, text) {
  await setComposerText(page, text);
  await clickSend(page);
}

export function msgById(page, id) {
  return page.locator(`.msg[data-message-id="${id}"]`);
}

export async function hoverMessage(page, id) {
  const msg = msgById(page, id);
  await msg.waitFor({ timeout: 10000 });
  await msg.scrollIntoViewIfNeeded();
  await msg.hover();
  return msg;
}

export async function openReactionMenu(page, msgId) {
  const msg = await hoverMessage(page, msgId);
  const btn = msg.locator(`[aria-label="${dictValue("en", "chat.react")}"]`);
  await btn.waitFor({ state: "visible", timeout: 5000 });
  await btn.click();
  const menu = msg.locator(".emoji-picker[role='menu']");
  await menu.waitFor({ timeout: 5000 });
  return { msg, menu };
}

export async function addReactionFromMenu(page, msgId, menuSelector) {
  const { msg, menu } = await openReactionMenu(page, msgId);
  await menu.locator(menuSelector).click();
  await waitFor(async () => (await menu.count()) === 0, "reaction menu closed", 5000, 80);
  return msg;
}

export function reactionItem(page, msgId, key) {
  return msgById(page, msgId).locator(`.reaction-item[data-reaction-key="${key}"]`);
}

/** Dispatch a paste event with a real File on the composer textarea. */
export async function pasteFileIntoComposer(page, { bytes, name, mimeType }) {
  const arr = Array.from(bytes);
  await page.evaluate(
    ({ arr, name, mimeType }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(arr)], name, { type: mimeType }));
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: dt });
      const ta = document.querySelector(".composer-input");
      if (!ta) throw new Error("composer textarea missing");
      ta.focus();
      ta.dispatchEvent(ev);
    },
    { arr, name, mimeType }
  );
}

/** Same as pasteFileIntoComposer but transfers bytes as base64 (fast for multi-MB files). */
export async function pasteBase64IntoComposer(page, { base64, name, mimeType }) {
  await page.evaluate(
    ({ base64, name, mimeType }) => {
      const bin = atob(base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], name, { type: mimeType }));
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: dt });
      const ta = document.querySelector(".composer-input");
      if (!ta) throw new Error("composer textarea missing");
      ta.focus();
      ta.dispatchEvent(ev);
    },
    { base64, name, mimeType }
  );
}

/** English byte formatting identical to src/lib/format.ts formatBytes(n, "en"). */
export function formatBytesEn(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0";
  const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
  if (bytes < 1024) return `${nf.format(bytes)} B`;
  if (bytes < 1024 * 1024) return `${nf.format(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${nf.format(bytes / (1024 * 1024))} MB`;
  return `${nf.format(bytes / (1024 * 1024 * 1024))} GB`;
}

/** Drag-enter then drop a file on the GIF panel (returns while dragover is active if stopBeforeDrop). */
export async function dragFileOverGifPanel(page, { bytes, name, mimeType }) {
  const arr = Array.from(bytes);
  await page.evaluate(
    ({ arr, name, mimeType }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(arr)], name, { type: mimeType }));
      const panel = document.querySelector(".gif-panel");
      if (!panel) throw new Error("gif panel missing");
      panel.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: dt }));
      panel.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: dt }));
    },
    { arr, name, mimeType }
  );
}

export async function dropFileOnGifPanel(page, { bytes, name, mimeType }) {
  const arr = Array.from(bytes);
  await page.evaluate(
    ({ arr, name, mimeType }) => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(arr)], name, { type: mimeType }));
      const panel = document.querySelector(".gif-panel");
      if (!panel) throw new Error("gif panel missing");
      panel.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    },
    { arr, name, mimeType }
  );
}

export { ROOT, sleep, assert, assertEqual, apiJson, waitFor, switchToEnglish, newLoggedPage };
