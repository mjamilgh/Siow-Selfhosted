// Steps 15-18: reduced-motion behavior, Persian RTL / in-app language
// switch, message deletion + reload persistence + storage report, and a
// server restart without an online GIF provider (upload-only mode).
import net from "node:net";
import {
  SEL,
  TEST_SERVER_EXE,
  dictValue,
  fillTemplate,
  assert,
  assertEqual,
  waitFor,
  sleep,
  apiJson,
  apiStorage,
  apiMessages,
  currentMaxMessageId,
  waitNewMessage,
  openChannel,
  reloadOnline,
  waitOnline,
  loginViaUi,
  openEmojiPicker,
  openGifPicker,
  closePicker,
  pickerTab,
  openAdminEmojis,
  closeModal,
  openSettings,
  hoverMessage,
  msgById,
  reactionItem,
  adminRowById,
  newTrackedPage,
} from "./helpers.mjs";
import { startHeadlessServer, apiLogin } from "../lib.mjs";
import { makeGif } from "./fixtures.mjs";

const ARROW = "\u00d7";
const norm = (s) => s.replace(/\s+/g, " ").trim();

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

function mainGifSection(pop) {
  return pop.locator(".gif-content > .gif-section:not(.gif-recents)");
}

function gifBlock(page, msgId) {
  return msgById(page, msgId).locator(".msg-gif[data-gif-attachment]");
}

function tileByTitle(scope, title, lang = "en") {
  const aria = fillTemplate(dictValue(lang, "gif.previewAria"), { title });
  return scope.locator('.gif-tile[aria-label="' + aria + '"]');
}

async function waitImgLoaded(locator, message, timeout = 15000) {
  await waitFor(
    async () => {
      try {
        if ((await locator.count()) === 0) return false;
        return await locator.first().evaluate((el) => el.complete && el.naturalWidth > 0);
      } catch {
        return false;
      }
    },
    message,
    timeout,
    120
  );
}

async function waitGifHeading(pop, headingKey, lang = "en", timeout = 15000) {
  const expected = dictValue(lang, headingKey);
  await waitFor(
    async () => {
      if ((await pop.locator(".gif-state.gif-loading").count()) > 0) return false;
      const sec = mainGifSection(pop);
      if ((await sec.count()) === 0) return false;
      const h = (await sec.locator("h4").innerText()).trim();
      return h === expected;
    },
    `GIF section heading ${lang}:${headingKey}`,
    timeout,
    120
  );
  return mainGifSection(pop);
}

async function waitPickerClosed(page) {
  await page.waitForFunction(() => !document.querySelector(".emoji-center-pop"), null, { timeout: 10000 });
}

async function waitGated(gif, message, timeout = 8000) {
  await waitFor(
    async () => {
      if ((await gif.count()) === 0) return false;
      return ((await gif.getAttribute("class")) ?? "").includes("is-gated");
    },
    message,
    timeout,
    100
  );
}

async function waitUngated(gif, message, timeout = 8000) {
  await waitFor(
    async () => {
      if ((await gif.count()) === 0) return false;
      return !((await gif.getAttribute("class")) ?? "").includes("is-gated");
    },
    message,
    timeout,
    100
  );
}

async function waitCustomEmojiImg(page, msgId, id, shortcode, label) {
  const img = msgById(page, msgId).locator(
    `img.msg-emoji[data-emoji-id="${id}"][data-emoji-shortcode="${shortcode}"]`
  );
  await waitImgLoaded(img, `${label}: custom emoji ${shortcode} image loaded`);
  return img;
}

async function waitReaction(page, msgId, key, expectedCount, label) {
  const item = reactionItem(page, msgId, key);
  await item.waitFor({ timeout: 10000 });
  await waitFor(
    async () => {
      const c = item.locator(".reaction-count");
      if ((await c.count()) === 0) return false;
      return (await c.innerText()).trim() === String(expectedCount);
    },
    `${label}: reaction ${key} count ${expectedCount}`,
    8000,
    100
  );
  return item;
}

export async function runMiscSteps(ctx, step) {
  const { owner, alice, bob, base, mock, tracker } = ctx;
  const ap = alice.page;
  const bp = bob.page;
  const op = owner.page;

  // ------------------------------------------------------------------ step 15
  await step(15, "Reduced motion: gated GIFs, static previews, reply preview, OS + app setting behavior", async () => {
    await ap.emulateMedia({ reducedMotion: "reduce" });
    await waitFor(
      async () => (await ap.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches)) === true,
      "OS reduced-motion media query active",
      5000,
      80
    );

    const checkSmallGated = async (msgId, label, expectSubstr) => {
      const gif = gifBlock(ap, msgId);
      await gif.waitFor({ timeout: 8000 });
      await waitGated(gif, `${label}: small GIF gated under reduced motion`);
      const staticBlock = gif.locator(".msg-gif-static");
      await staticBlock.waitFor({ timeout: 5000 });
      const text = norm(await staticBlock.innerText());
      assert(text.includes(expectSubstr), `${label}: gated text includes expected label, got: ${text}`);
      assert(
        (await gif.locator(".msg-gif-play").innerText()).includes(dictValue("en", "gif.showAnimation")),
        `${label}: play button labelled`
      );
      assertEqual(await gif.locator(".msg-gif-btn").count(), 0, `${label}: no inline animation before play`);
      return gif;
    };

    const good1 = await checkSmallGated(
      ctx.msgs.gifGood1,
      "gifGood1",
      dictValue("en", "gif.reducedMotionShort")
    );
    const upload = await checkSmallGated(
      ctx.msgs.gifUpload,
      "gifUpload",
      dictValue("en", "gif.reducedMotionShort")
    );
    assert((await upload.getAttribute("class")).includes("is-large") === false, "small uploaded GIF not marked large");
    await checkSmallGated(ctx.msgs.gifBigPaste, "gifBigPaste", dictValue("en", "gif.reducedMotionShort"));
    await checkSmallGated(ctx.msgs.gifBig, "gifBig", dictValue("en", "gif.reducedMotionShort"));

    // Reply preview renders a static placeholder instead of an animated thumbnail.
    const replyPrev = msgById(ap, ctx.msgs.gifReply).locator(".msg-reply-preview");
    await replyPrev.waitFor({ timeout: 8000 });
    const staticReply = replyPrev.locator(".msg-reply-media.is-static");
    await staticReply.waitFor({ timeout: 8000 });
    assert(
      (await staticReply.innerText()).includes(dictValue("en", "gif.replyPreview")),
      "reduced-motion reply preview shows GIF attachment label"
    );
    assertEqual(await replyPrev.locator(".msg-reply-thumb").count(), 0, "no animated reply thumbnail under reduced motion");

    // Clicking Play on a small GIF un-gates just that message.
    await good1.locator(".msg-gif-play").click();
    await waitUngated(good1, "gifGood1 ungated after click-to-play");
    await waitImgLoaded(good1.locator(".msg-gif-btn img"), "gifGood1 img loaded after click-to-play");

    // Picker: tiles and previews are static until explicitly played/animated.
    await openGifPicker(ap);
    const pop = ap.locator(SEL.picker);
    await waitGifHeading(pop, "gif.trending");
    const motionToggle = pop.locator(".gif-motion-toggle");
    await motionToggle.waitFor({ timeout: 5000 });
    assertEqual((await motionToggle.innerText()).trim(), dictValue("en", "gif.showAnimations"), "motion toggle offers Show animations");
    await waitFor(async () => (await pop.locator(".gif-tile").count()) >= 3, "GIF tiles rendered", 8000, 100);
    const tileCount = await pop.locator(".gif-tile").count();
    assert(tileCount >= 3, `expected at least 3 GIF tiles, got ${tileCount}`);
    assertEqual(await pop.locator(".gif-tile .gif-tile-static").count(), tileCount, "all GIF tiles static under reduced motion");
    assertEqual(await pop.locator(".gif-tile img").count(), 0, "no GIF tile images under reduced motion");
    assert((await mainGifSection(pop).locator(".gif-tile .gif-tile-static").first().innerText()).includes("Synthetic Sparkle"), "static tile shows title text");

    await tileByTitle(mainGifSection(pop), "Synthetic Sparkle").click();
    const onlinePreview = pop.locator('[data-gif-preview="online"]');
    await onlinePreview.waitFor({ timeout: 8000 });
    const staticPrev = onlinePreview.locator(".gif-static");
    await staticPrev.waitFor({ timeout: 5000 });
    assert((await staticPrev.innerText()).includes(dictValue("en", "gif.reducedMotionShort")), "online preview static placeholder");
    const showBtn = staticPrev.locator("button");
    assert((await showBtn.innerText()).includes(dictValue("en", "gif.showAnimation")), "preview Play animation button label");
    assertEqual(await onlinePreview.locator(".gif-preview-media img").count(), 0, "no preview image before Play animation");
    await ctx.shot(ap, "15-reduced-motion");

    await showBtn.click();
    await waitImgLoaded(onlinePreview.locator(".gif-preview-media img"), "online preview img loads after Play animation");
    await onlinePreview.locator(".gif-back-btn").click();
    await waitFor(async () => (await pop.locator(".gif-preview").count()) === 0, "back to GIF list from preview", 5000, 80);
    await waitGifHeading(pop, "gif.trending");

    // "Show animations" overrides static previews for the mounted picker.
    await motionToggle.click();
    await waitFor(async () => (await motionToggle.innerText()).trim() === dictValue("en", "gif.hideAnimations"), "motion toggle switches to Use static previews", 5000, 80);
    await waitFor(async () => (await pop.locator(".gif-tile img").count()) === tileCount, "all tiles animate after override", 8000, 100);
    assertEqual(await pop.locator(".gif-tile .gif-tile-static").count(), 0, "no static tile placeholders after override");
    await waitImgLoaded(mainGifSection(pop).locator(".gif-tile img").first(), "tile img loaded after override");

    await motionToggle.click();
    await waitFor(async () => (await motionToggle.innerText()).trim() === dictValue("en", "gif.showAnimations"), "motion toggle returns to Show animations", 5000, 80);
    await waitFor(async () => (await pop.locator(".gif-tile .gif-tile-static").count()) === tileCount, "tiles return to static", 8000, 100);
    assertEqual(await pop.locator(".gif-tile img").count(), 0, "tile images removed when returning to static");

    // Uploaded-file preview is also static under reduced motion (not sent).
    await pop.locator("[data-gif-upload-input]").setInputFiles({
      name: "reduced-upload.gif",
      mimeType: "image/gif",
      buffer: ctx.buffers.uploadGif,
    });
    const upPrev = pop.locator('[data-gif-preview="upload"]');
    await upPrev.waitFor({ timeout: 8000 });
    const upStatic = upPrev.locator(".gif-static");
    await upStatic.waitFor({ timeout: 5000 });
    assert((await upStatic.innerText()).includes(dictValue("en", "gif.reducedMotionShort")), "upload preview static placeholder");
    assert((await upStatic.locator("button").innerText()).includes(dictValue("en", "gif.showAnimation")), "upload preview Play animation label");
    assertEqual(await upPrev.locator(".gif-preview-media img").count(), 0, "no upload preview image before Play");
    await upPrev.locator(".gif-back-btn").click();
    await waitFor(async () => (await pop.locator(".gif-preview").count()) === 0, "back from upload preview", 5000, 80);
    await closePicker(ap);

    // App reduce-motion setting starts off even though the OS prefers reduced motion.
    await openSettings(ap, "en");
    const settingBox = ap.locator("[data-setting-reduce-motion]");
    await settingBox.waitFor({ timeout: 5000 });
    assertEqual(await settingBox.isChecked(), false, "app reduce-motion setting default off");
    await closeModal(ap);

    // Clear the OS preference: UI animates again and global GIFs un-gate.
    await ap.emulateMedia({ reducedMotion: null });
    await waitFor(
      async () => (await ap.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches)) === false,
      "OS reduced-motion media query cleared",
      5000,
      80
    );
    await waitUngated(upload, "gifUpload ungated after OS preference cleared");
    await openGifPicker(ap);
    const pop2 = ap.locator(SEL.picker);
    await waitGifHeading(pop2, "gif.trending");
    assertEqual(await pop2.locator(".gif-motion-toggle").count(), 0, "no motion toggle when OS allows motion");
    await waitFor(async () => (await pop2.locator(".gif-tile img").count()) >= 3, "tiles animate with OS motion allowed", 8000, 100);
    assertEqual(await pop2.locator(".gif-tile .gif-tile-static").count(), 0, "no static tiles with OS motion allowed");
    await waitImgLoaded(mainGifSection(pop2).locator(".gif-tile img").first(), "tile img loaded after OS reset");
    await closePicker(ap);

    // App-level setting: turn on -> static GIFs + static reply preview.
    await openSettings(ap, "en");
    await settingBox.waitFor({ timeout: 5000 });
    await settingBox.check();
    await closeModal(ap);
    await waitGated(upload, "small GIF gated by app reduce-motion setting");
    const uploadStatic = upload.locator(".msg-gif-static");
    await uploadStatic.waitFor({ timeout: 5000 });
    assert(
      (await uploadStatic.innerText()).includes(dictValue("en", "gif.reducedMotionShort")),
      "app reduce-motion gates small GIF with static label"
    );
    assertEqual(await upload.locator(".msg-gif-btn").count(), 0, "app reduce-motion removes inline GIF animation");
    const replyPrev2 = msgById(ap, ctx.msgs.gifReply).locator(".msg-reply-preview");
    await waitFor(
      async () => (await replyPrev2.locator(".msg-reply-media.is-static").count()) === 1,
      "reply preview becomes static with app reduce-motion",
      8000,
      100
    );
    assert(
      (await replyPrev2.locator(".msg-reply-media.is-static").innerText()).includes(dictValue("en", "gif.replyPreview")),
      "static reply preview label under app setting"
    );
    assertEqual(await replyPrev2.locator(".msg-reply-thumb").count(), 0, "no reply thumbnail under app setting");

    // Turn the app setting back off -> inline GIFs + reply thumbnail return; large GIFs stay gated.
    await openSettings(ap, "en");
    await settingBox.waitFor({ timeout: 5000 });
    assertEqual(await settingBox.isChecked(), true, "app reduce-motion checkbox reflects enabled state");
    await settingBox.uncheck();
    await closeModal(ap);
    await waitUngated(upload, "gifUpload ungated after app setting disabled");
    await waitImgLoaded(upload.locator(".msg-gif-btn img"), "gifUpload img loaded after app setting disabled");
    await waitFor(
      async () => (await replyPrev2.locator(".msg-reply-thumb").count()) === 1,
      "reply thumbnail returns after app setting disabled",
      8000,
      100
    );
    assertEqual(await replyPrev2.locator(".msg-reply-media.is-static").count(), 0, "static reply placeholder removed");
    await waitImgLoaded(replyPrev2.locator(".msg-reply-thumb"), "reply thumbnail loaded after app setting disabled");
    const bigPaste = gifBlock(ap, ctx.msgs.gifBigPaste);
    await waitGated(bigPaste, "large GIF stays gated after app setting disabled");
    assert(
      (await bigPaste.locator(".msg-gif-static").innerText()).includes(dictValue("en", "gif.largeTapToPlay")),
      "large GIF gated text mentions tap to load animation"
    );

    await openGifPicker(ap);
    const pop3 = ap.locator(SEL.picker);
    await waitGifHeading(pop3, "gif.trending");
    assertEqual(await pop3.locator(".gif-motion-toggle").count(), 0, "no motion toggle when app reduce-motion is off");
    await waitFor(async () => (await pop3.locator(".gif-tile img").count()) >= 3, "tiles animate when app reduce-motion is off", 8000, 100);
    await waitImgLoaded(mainGifSection(pop3).locator(".gif-tile img").first(), "tile img loaded with app setting off");
    await closePicker(ap);

    const settingsRaw = await ap.evaluate(() => localStorage.getItem("siow.settings.v1"));
    let parsedSettings = null;
    try {
      parsedSettings = settingsRaw ? JSON.parse(settingsRaw) : null;
    } catch {
      parsedSettings = null;
    }
    assert(
      parsedSettings && parsedSettings.desktop && parsedSettings.desktop.reduceMotion === false,
      `localStorage settings desktop.reduceMotion === false, got: ${settingsRaw}`
    );
    return "OS + app reduced-motion gating, static tiles/previews, reply placeholder, play overrides, and persisted setting verified";
  });

  // ------------------------------------------------------------------ step 16
  await step(16, "Persian RTL experience, localized Emoji/GIF/Admin strings, and in-app switch to English/LTR", async () => {
    const faCtx = await ctx.browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "fa-IR" });
    ctx.extraContexts.push(faCtx);
    try {
      const p = await newTrackedPage(faCtx, "persian", ctx.tracker, ctx.logs);
      await p.goto(ctx.webUrl, { waitUntil: "domcontentloaded" });
      await p.locator(".welcome-title").waitFor({ timeout: 15000 });
      await p.waitForFunction(() => document.documentElement.lang === "fa" && document.documentElement.dir === "rtl");
      assertEqual((await p.locator(".welcome-title").innerText()).trim(), dictValue("fa", "welcome.title"), "welcome title in Persian");
      const langButtons = p.locator(".lang-toggle button");
      assertEqual(await langButtons.count(), 2, "two welcome language buttons");
      assertEqual(await langButtons.nth(0).getAttribute("aria-pressed"), "true", "Persian button initially pressed");
      assert((await langButtons.nth(0).innerText()).includes("فارسی"), "first language button is Persian");
      assert((await langButtons.nth(1).innerText()).includes("English"), "second language button is English");

      // Welcome language toggle: fa -> en -> fa.
      await langButtons.nth(1).click();
      await waitFor(
        async () =>
          await p.evaluate(() => document.documentElement.lang === "en" && document.documentElement.dir === "ltr"),
        "welcome switches to English/LTR",
        5000,
        80
      );
      await waitFor(
        async () => (await p.locator(".welcome-title").innerText()).trim() === dictValue("en", "welcome.title"),
        "welcome title switches to English",
        5000,
        80
      );
      await p.locator(".lang-toggle button").nth(0).click();
      await waitFor(
        async () =>
          await p.evaluate(() => document.documentElement.lang === "fa" && document.documentElement.dir === "rtl"),
        "welcome switches back to Persian/RTL",
        5000,
        80
      );
      await waitFor(
        async () => (await p.locator(".welcome-title").innerText()).trim() === dictValue("fa", "welcome.title"),
        "welcome title switches back to Persian",
        5000,
        80
      );

      // Connect + login as the owner in Persian.
      await p.getByRole("button", { name: dictValue("fa", "welcome.clientCta"), exact: true }).click();
      await p.locator(".connect-inner").waitFor({ timeout: 10000 });
      await p.locator(".connect-address-card input").fill(ctx.base);
      await p.locator(SEL.loginUser).fill(ctx.ownerCreds.username);
      await p.locator(SEL.loginPass).fill(ctx.ownerCreds.password);
      await p.locator(SEL.submit).click();
      await p.locator(".app-shell").waitFor({ timeout: 15000 });
      await waitOnline(p);
      await p.waitForFunction(() => document.documentElement.lang === "fa" && document.documentElement.dir === "rtl");
      // Channel labels are localized in the UI (general -> عمومی), so open by the Persian label.
      await openChannel(p, dictValue("fa", "main.channel.general"));

      const rtlLayout = await p.evaluate(() => {
        const s = document.querySelector(".sidebar");
        const m = document.querySelector(".main-col");
        const sr = s ? s.getBoundingClientRect() : null;
        const mr = m ? m.getBoundingClientRect() : null;
        return {
          sx: sr ? sr.x : 0,
          mx: mr ? mr.x : 0,
          dir: s ? getComputedStyle(s).direction : "",
          mainDir: m ? getComputedStyle(m).direction : "",
        };
      });
      assert(rtlLayout.sx > rtlLayout.mx, `RTL layout places sidebar right of main (sidebar=${rtlLayout.sx}, main=${rtlLayout.mx})`);
      assertEqual(rtlLayout.dir, "rtl", "sidebar computed direction is rtl");

      // Emoji tab strings in Persian.
      const popFa = await openEmojiPicker(p);
      assertEqual(await popFa.getAttribute("aria-label"), dictValue("fa", "emoji.pickerTitle"), "picker dialog aria-label in Persian");
      const tabPairs = [
        ["emoji", "emoji.tabEmoji"],
        ["server", "emoji.tabServer"],
        ["gif", "emoji.tabGif"],
      ];
      for (const [id, key] of tabPairs) {
        const tab = popFa.locator(`[data-emoji-tab="${id}"]`);
        assertEqual(norm(await tab.innerText()), dictValue("fa", key), `Persian tab label ${key}`);
      }
      const closeBtn = popFa.locator(".emoji-center-close");
      assertEqual(await closeBtn.getAttribute("aria-label"), dictValue("fa", "emoji.close"), "picker close aria-label in Persian");
      assertEqual(await closeBtn.getAttribute("title"), dictValue("fa", "emoji.close"), "picker close title in Persian");
      const searchInput = popFa.locator(".emoji-search-input");
      assertEqual(await searchInput.getAttribute("placeholder"), dictValue("fa", "emoji.searchPlaceholder"), "Unicode search placeholder in Persian");
      await searchInput.fill("waving");
      const wave = popFa.locator('button[data-emoji-cell][data-emoji="👋"]');
      await wave.waitFor({ timeout: 8000 });
      const waveTitle = await wave.getAttribute("title");
      assert(waveTitle && waveTitle !== "Waving hand", `waving emoji title localized in Persian, got: ${waveTitle}`);
      assertEqual(waveTitle, "دست تکان‌دادن", "waving emoji Persian name");
      assertEqual(
        await wave.getAttribute("aria-label"),
        fillTemplate(dictValue("fa", "emoji.insertLabel"), { name: waveTitle }),
        "Unicode cell aria-label in Persian"
      );
      await popFa.locator(".emoji-search-clear").click();
      await waitFor(async () => (await searchInput.inputValue()) === "", "Unicode search cleared", 5000, 80);

      // Server tab strings + localized custom-emoji cells.
      await popFa.locator('[data-emoji-tab="server"]').click();
      await popFa.locator('[data-emoji-section="server-all"]').waitFor({ timeout: 8000 });
      assertEqual(await popFa.locator(".emoji-search-input").getAttribute("placeholder"), dictValue("fa", "emoji.searchServerPlaceholder"), "server search placeholder in Persian");
      assertEqual(norm(await popFa.locator('[data-emoji-section="server-all"] h4').innerText()), dictValue("fa", "emoji.allServerEmojis"), "server all-emojis heading in Persian");
      const partyCell = popFa.locator(`[data-emoji-section="server-all"] [data-emoji-id="${ctx.ids.party}"]`);
      await partyCell.waitFor({ timeout: 8000 });
      assertEqual(await partyCell.getAttribute("data-emoji-shortcode"), "siow_party", "party cell shortcode in Persian picker");
      assertEqual(
        await partyCell.getAttribute("aria-label"),
        fillTemplate(dictValue("fa", "emoji.serverInsertLabel"), { shortcode: "siow_party" }),
        "party cell aria-label in Persian"
      );
      await popFa.locator(`[data-emoji-section="server-all"] [data-emoji-id="${ctx.ids.heart}"]`).waitFor({ timeout: 8000 });

      // GIF tab in Persian: labels, tiles, preview, empty, unavailable, clear-to-trending.
      await popFa.locator('[data-emoji-tab="gif"]').click();
      await popFa.locator(".gif-panel").waitFor({ timeout: 8000 });
      const gifInput = popFa.locator(".gif-search-input");
      assertEqual(await gifInput.getAttribute("placeholder"), dictValue("fa", "gif.searchPlaceholder"), "GIF search placeholder in Persian");
      assertEqual(
        norm(await popFa.locator(".gif-provider-note").innerText()),
        fillTemplate(dictValue("fa", "gif.poweredBy"), { provider: "Giphy" }),
        "GIF provider note in Persian"
      );
      const secFa = await waitGifHeading(popFa, "gif.trending", "fa");
      await waitFor(async () => (await secFa.locator(".gif-tile").count()) === 3, "three trending GIF tiles in Persian UI", 8000, 100);
      const sparkleFa = tileByTitle(secFa, "Synthetic Sparkle", "fa");
      await sparkleFa.waitFor({ timeout: 8000 });
      assertEqual(await sparkleFa.getAttribute("title"), `Synthetic Sparkle (160 ${ARROW} 120)`, "Persian UI tile title dimensions");
      await sparkleFa.click();
      const prevFa = popFa.locator('[data-gif-preview="online"]');
      await prevFa.waitFor({ timeout: 8000 });
      assertEqual(await prevFa.getAttribute("aria-label"), dictValue("fa", "gif.previewTitle"), "GIF preview aria-label in Persian");
      assertEqual(norm(await prevFa.locator(".gif-preview-title").innerText()), "Synthetic Sparkle", "GIF preview title");
      assertEqual(norm(await prevFa.locator(".gif-preview-hint").innerText()), dictValue("fa", "gif.previewHint"), "GIF preview hint in Persian");
      assert((await prevFa.locator(".gif-send-btn").innerText()).includes(dictValue("fa", "gif.send")), "GIF send button label in Persian");
      assert((await prevFa.locator(".gif-back-btn").innerText()).includes(dictValue("fa", "gif.back")), "GIF back button label in Persian");
      await prevFa.locator(".gif-back-btn").click();
      await waitFor(async () => (await popFa.locator(".gif-preview").count()) === 0, "back from Persian GIF preview", 5000, 80);
      await waitGifHeading(popFa, "gif.trending", "fa");

      await gifInput.fill("empty");
      const emptyFa = popFa.locator(".gif-state.gif-empty[role='status']");
      await emptyFa.waitFor({ timeout: 8000 });
      assertEqual(norm(await emptyFa.innerText()), dictValue("fa", "gif.empty"), "GIF empty text in Persian");
      assertEqual(norm(await mainGifSection(popFa).locator("h4").innerText()), dictValue("fa", "gif.results"), "GIF results heading in Persian");

      await gifInput.fill("unavailable");
      const errFa = popFa.locator(".gif-state.gif-error[role='alert']");
      await errFa.waitFor({ timeout: 8000 });
      await waitFor(
        async () => (await errFa.innerText()).includes(dictValue("fa", "gif.errorUnavailable")),
        "GIF unavailable error message in Persian",
        8000,
        100
      );
      assert((await errFa.locator("button").innerText()).includes(dictValue("fa", "gif.retry")), "GIF retry button in Persian");

      await popFa.locator(".gif-search .emoji-search-clear").click();
      await waitFor(async () => (await gifInput.inputValue()) === "", "GIF search cleared in Persian UI", 5000, 80);
      await waitGifHeading(popFa, "gif.trending", "fa");
      await waitFor(async () => (await mainGifSection(popFa).locator(".gif-tile").count()) === 3, "trending restored in Persian UI", 8000, 100);
      await closePicker(p);

      // Admin Emojis tab in Persian.
      await openAdminEmojis(p, "fa");
      assertEqual(norm(await p.locator("[data-emoji-admin] .admin-tab-title").innerText()), dictValue("fa", "admin.emoji.title"), "admin emoji tab title in Persian");
      assert((await p.locator("[data-emoji-upload-submit]").innerText()).includes(dictValue("fa", "admin.emoji.uploadButton")), "admin upload button in Persian");
      const sectionTitles = (await p.locator("[data-emoji-admin] .emoji-admin-section-title").allInnerTexts()).map(norm);
      assert(sectionTitles.some((s) => s.includes(dictValue("fa", "admin.emoji.uploadTitle"))), `upload section title in Persian, got: ${sectionTitles.join(" | ")}`);
      assert(sectionTitles.some((s) => s.includes(dictValue("fa", "admin.emoji.libraryTitle"))), `library section title in Persian, got: ${sectionTitles.join(" | ")}`);
      await waitFor(async () => (await p.locator("[data-emoji-admin-row]").count()) === 2, "two emoji rows in Persian admin", 8000, 120);
      const partyRowText = norm(await adminRowById(p, ctx.ids.party).innerText());
      assert(partyRowText.includes("Siow Party"), "party row name in Persian admin");
      assert(partyRowText.includes(":siow_party:"), "party shortcode in Persian admin");
      assert(partyRowText.includes(dictValue("fa", "admin.emoji.badgeEnabled")), `party enabled badge in Persian, got: ${partyRowText}`);
      assert(partyRowText.includes(dictValue("fa", "admin.emoji.animated")), `party animated badge in Persian, got: ${partyRowText}`);
      await ctx.shot(p, "16-persian-rtl");
      await closeModal(p);

      // In-app language switch (Settings -> language cards) to English/LTR.
      await openSettings(p, "fa");
      const langCards = p.locator(".modal-backdrop .lang-card");
      assertEqual(await langCards.count(), 2, "two language cards in settings");
      const natives = (await p.locator(".modal-backdrop .lang-card-native").allInnerTexts()).map((s) => s.trim());
      assert(natives.includes("فارسی") && natives.includes("English"), `language card labels, got: ${natives.join(" | ")}`);
      const enCard = p.locator(".modal-backdrop .lang-card", { hasText: "English" });
      assertEqual(await enCard.count(), 1, "English language card present");
      await enCard.click();
      await waitFor(
        async () => await p.evaluate(() => document.documentElement.lang === "en" && document.documentElement.dir === "ltr"),
        "in-app language switch updates html to English/LTR",
        5000,
        80
      );
      await waitFor(async () => (await enCard.getAttribute("aria-pressed")) === "true", "English card pressed after switch", 5000, 80);
      assertEqual(await p.locator(".modal-backdrop .lang-card", { hasText: "فارسی" }).getAttribute("aria-pressed"), "false", "Persian card unpressed after switch");
      assert(norm(await p.locator(".modal-backdrop .modal").innerText()).includes(dictValue("en", "settings.language")), "settings modal now in English");
      await closeModal(p);

      const ltrLayout = await p.evaluate(() => {
        const s = document.querySelector(".sidebar");
        const m = document.querySelector(".main-col");
        const sr = s ? s.getBoundingClientRect() : null;
        const mr = m ? m.getBoundingClientRect() : null;
        return { sx: sr ? sr.x : 0, mx: mr ? mr.x : 0, dir: s ? getComputedStyle(s).direction : "" };
      });
      assert(ltrLayout.sx < ltrLayout.mx, `LTR layout places sidebar left of main (sidebar=${ltrLayout.sx}, main=${ltrLayout.mx})`);
      assertEqual(ltrLayout.dir, "ltr", "sidebar computed direction is ltr");
      assertEqual(await p.locator(".composer-emoji-btn").getAttribute("aria-label"), dictValue("en", "emoji.openPicker"), "emoji button aria-label in English");

      const popEn = await openEmojiPicker(p);
      assertEqual(await popEn.locator(".emoji-search-input").getAttribute("placeholder"), dictValue("en", "emoji.searchPlaceholder"), "Unicode search placeholder after switch");
      assertEqual(norm(await popEn.locator('[data-emoji-tab="emoji"]').innerText()), dictValue("en", "emoji.tabEmoji"), "emoji tab label after switch");
      assertEqual(norm(await popEn.locator('[data-emoji-tab="server"]').innerText()), dictValue("en", "emoji.tabServer"), "server tab label after switch");
      assertEqual(norm(await popEn.locator('[data-emoji-tab="gif"]').innerText()), dictValue("en", "emoji.tabGif"), "gif tab label after switch");
      await popEn.locator('[data-emoji-tab="gif"]').click();
      await popEn.locator(".gif-panel").waitFor({ timeout: 8000 });
      await waitGifHeading(popEn, "gif.trending", "en");
      assertEqual(
        norm(await popEn.locator(".gif-provider-note").innerText()),
        fillTemplate(dictValue("en", "gif.poweredBy"), { provider: "Giphy" }),
        "provider note in English after switch"
      );
      await waitFor(async () => (await mainGifSection(popEn).locator(".gif-tile").count()) === 3, "trending tiles in English after switch", 8000, 100);
      await closePicker(p);
      await ctx.shot(p, "16-english-ltr");
      return "Persian/RTL welcome, picker, GIF tab, admin emojis, and in-app Settings switch to English/LTR verified";
    } finally {
      try {
        if (!faCtx.isClosed()) await faCtx.close();
      } catch {
        // cleanup best-effort
      }
    }
  });

  // ------------------------------------------------------------------ step 17
  await step(17, "Delete GIF message, storage accounting, and reload persistence for emojis/GIFs/prefs", async () => {
    assert(ctx.storage && ctx.storage.before, "baseline storage snapshot was captured before GIF steps");
    const before = ctx.storage.before;
    const storageOwner = await apiStorage(base, owner.token);
    assertEqual(storageOwner.status, 200, `owner storage report: ${storageOwner.text}`);
    const storageAlice = await apiStorage(base, alice.token);
    assertEqual(storageAlice.status, 403, "regular member cannot read storage report");
    const after = storageOwner.json;

    const expectedGifs = [
      { filename: "good1.gif", size: ctx.sizes.good1 },
      { filename: "big1.gif", size: ctx.sizes.big1 },
      { filename: "upload.gif", size: ctx.sizes.upload },
      { filename: "pasted.gif", size: ctx.sizes.pasted },
      { filename: "big-upload.gif", size: ctx.sizes.bigUpload },
      { filename: "big-paste.gif", size: ctx.sizes.bigPaste },
    ];
    for (const g of expectedGifs) {
      assert(Number.isFinite(g.size) && g.size > 0, `${g.filename} size recorded (${g.size})`);
    }
    const expectedSum = expectedGifs.reduce((n, g) => n + g.size, 0);
    assertEqual(after.file_count, before.file_count + expectedGifs.length, "storage file_count grew by six GIF files");
    assertEqual(after.attachment_bytes, before.attachment_bytes + expectedSum, "attachment_bytes grew by the six GIF sizes");
    assertEqual(after.total_bytes, after.attachment_bytes, "total_bytes equals attachment_bytes");
    assertEqual(after.orphan_count, 0, "no orphan files on disk");
    assertEqual(after.orphan_bytes, 0, "no orphan bytes");
    assert(Array.isArray(after.files), "storage report includes files list");
    for (const g of expectedGifs) {
      const entry = after.files.find((f) => f.filename === g.filename);
      assert(entry, `storage report lists ${g.filename}`);
      assertEqual(entry.mime, "image/gif", `${g.filename} mime`);
      assertEqual(entry.size, g.size, `${g.filename} size`);
      assertEqual(entry.orphan, false, `${g.filename} orphan flag false`);
      assertEqual(entry.exists_on_disk, true, `${g.filename} exists on disk`);
      assert(entry.message_id > 0, `${g.filename} attached to a message`);
      assertEqual(entry.channel_id, ctx.generalId, `${g.filename} channel_id`);
      assertEqual(entry.channel_name, "general", `${g.filename} channel_name`);
      assertEqual(entry.uploader && entry.uploader.username, "alice", `${g.filename} uploaded by alice`);
    }
    assertEqual(
      after.files.filter((f) => f.mime === "image/gif").length,
      expectedGifs.length,
      "exactly six GIF attachment rows present"
    );

    // Delete the uploaded GIF message through Alice's UI.
    const delId = ctx.msgs.gifUpload;
    const delMsg = await hoverMessage(ap, delId);
    const delBtn = delMsg.locator(`.msg-actions button[aria-label="${dictValue("en", "chat.delete")}"]`);
    await delBtn.waitFor({ state: "visible", timeout: 5000 });
    await delBtn.click();
    const confirm = delMsg.locator('.msg-confirm[role="alertdialog"]');
    await confirm.waitFor({ timeout: 5000 });
    assertEqual(await confirm.getAttribute("aria-label"), dictValue("en", "chat.delete"), "delete confirm aria-label");
    await confirm.locator(".msg-confirm-actions button.btn.btn-danger.btn-sm").click();

    for (const [label, page] of [["Alice", ap], ["Bob", bp]]) {
      const m = msgById(page, delId);
      await waitFor(
        async () => ((await m.getAttribute("class")) ?? "").includes("msg-is-deleted"),
        `${label}: GIF message marked deleted`,
        10000,
        100
      );
      const deletedNote = m.locator('.msg-deleted[role="note"]');
      await deletedNote.waitFor({ timeout: 5000 });
      assertEqual(norm(await deletedNote.innerText()), dictValue("en", "chat.deletedMessage"), `${label}: deleted note text`);
      assertEqual(await m.locator(".msg-gif").count(), 0, `${label}: deleted GIF is no longer rendered`);
      assertEqual(await m.locator(".msg-actions").count(), 0, `${label}: deleted message has no actions`);
    }

    // Attachment accounting is unchanged by deletion; the row stays linked, not orphaned.
    const afterDelRes = await apiStorage(base, owner.token);
    assertEqual(afterDelRes.status, 200, "storage report after delete");
    const afterDel = afterDelRes.json;
    assertEqual(afterDel.file_count, after.file_count, "file_count unchanged by message delete");
    assertEqual(afterDel.attachment_bytes, after.attachment_bytes, "attachment_bytes unchanged by message delete");
    assertEqual(afterDel.total_bytes, afterDel.attachment_bytes, "total_bytes still equals attachment_bytes after delete");
    assertEqual(afterDel.orphan_count, 0, "no orphan files after delete");
    const uploadEntry = afterDel.files.find((f) => f.filename === "upload.gif");
    assert(uploadEntry, "upload.gif remains in storage report");
    assertEqual(uploadEntry.message_id, delId, "upload.gif keeps message_id after delete");
    assertEqual(uploadEntry.orphan, false, "upload.gif not orphaned after delete");
    assertEqual(uploadEntry.exists_on_disk, true, "upload.gif still exists on disk after delete");
    const apiAfterDel = await apiMessages(base, owner.token, ctx.generalId, 100);
    const delApiMsg = apiAfterDel.find((m) => m.id === delId);
    assert(delApiMsg, "deleted message still returned by history API");
    assert(Boolean(delApiMsg.deleted_at), "deleted_at set in message API");
    assertEqual(delApiMsg.content, "", "deleted message content cleared in API");
    assertEqual((delApiMsg.attachments ?? []).length, 0, "deleted message API hydrates no attachments");
    assertEqual((delApiMsg.reactions ?? []).length, 0, "deleted message API hydrates no reactions");

    // Client preferences before reload.
    const rawBeforeReload = await ap.evaluate(() => localStorage.getItem("siow.emojiCenter.prefs.v1"));
    assert(rawBeforeReload, "emoji center prefs present in localStorage");
    const prefs = JSON.parse(rawBeforeReload);
    assert(Array.isArray(prefs.gifRecent) && prefs.gifRecent.length === 4, `four recent GIFs in prefs, got ${prefs.gifRecent ? prefs.gifRecent.length : "none"}`);
    assert(
      prefs.gifRecent.some((g) => g.kind === "online" && g.result && g.result.id === "good1"),
      "online Sparkle (good1) recorded in recent GIFs"
    );
    assert(
      prefs.gifRecent.some((g) => g.kind === "upload" && g.attachment && g.attachment.filename === "upload.gif"),
      "uploaded upload.gif recorded in recent GIFs"
    );
    assert(Array.isArray(prefs.customRecent) && prefs.customRecent.includes(ctx.ids.party), "party emoji recorded in customRecent");
    assert(prefs.unicodeFreq && prefs.unicodeFreq["✨"] === 2, `unicodeFreq sparkle is 2, got ${JSON.stringify(prefs.unicodeFreq)}`);
    ctx.prefsRaw = rawBeforeReload;

    // Reload both clients and re-open the channel.
    await reloadOnline(ap);
    await reloadOnline(bp);
    await openChannel(ap, "general");
    await openChannel(bp, "general");
    const rawAfterReload = await ap.evaluate(() => localStorage.getItem("siow.emojiCenter.prefs.v1"));
    assertEqual(rawAfterReload, rawBeforeReload, "emoji center prefs byte-identical after reload");

    const missingAlice = msgById(ap, ctx.msgs.gone).locator(".emoji-missing[data-emoji-id]");
    await missingAlice.waitFor({ timeout: 8000 });
    const goneId = await missingAlice.getAttribute("data-emoji-id");
    assert(goneId && goneId !== ctx.ids.heart && goneId !== ctx.ids.party, `deleted emoji id derived from fallback (${goneId})`);
    ctx.ids.gone = goneId;

    for (const [label, page] of [["Alice", ap], ["Bob", bp]]) {
      // Custom emoji in a regular message.
      await msgById(page, ctx.msgs.heart).waitFor({ timeout: 10000 });
      await waitCustomEmojiImg(page, ctx.msgs.heart, ctx.ids.heart, "siow_love", `${label} reload heart`);

      // Edited message + custom + Unicode reactions.
      const partyMsg = msgById(page, ctx.msgs.party);
      await partyMsg.waitFor({ timeout: 8000 });
      await waitCustomEmojiImg(page, ctx.msgs.party, ctx.ids.heart, "siow_love", `${label} reload edited`);
      assert(norm(await partyMsg.innerText()).includes("edited party"), `${label}: edited text visible after reload`);
      assertEqual(await partyMsg.locator(".msg-edited").count(), 1, `${label}: edited marker after reload`);
      const partyReaction = await waitReaction(page, ctx.msgs.party, `ce:${ctx.ids.party}`, 2, `${label} reload`);
      await waitImgLoaded(partyReaction.locator("img.reaction-custom-img"), `${label}: party reaction image loaded after reload`);
      assertEqual(await partyReaction.locator("img.reaction-custom-img").getAttribute("alt"), ":siow_party:", `${label}: party reaction alt`);
      const fireReaction = await waitReaction(page, ctx.msgs.party, "🔥", 1, `${label} reload`);
      assertEqual(norm(await fireReaction.locator(".reaction-emoji").innerText()), "🔥", `${label}: Unicode reaction glyph after reload`);

      // Reply preview and body custom emoji.
      const replyMsg = msgById(page, ctx.msgs.reply);
      await replyMsg.waitFor({ timeout: 8000 });
      const replyPreview = replyMsg.locator(".msg-reply-preview");
      await waitImgLoaded(
        replyPreview.locator(`img.msg-emoji[data-emoji-id="${ctx.ids.heart}"][data-emoji-shortcode="siow_love"]`),
        `${label}: reply preview heart emoji loaded after reload`
      );
      await waitImgLoaded(
        replyMsg.locator(`.msg-text img.msg-emoji[data-emoji-id="${ctx.ids.heart}"][data-emoji-shortcode="siow_love"]`),
        `${label}: reply body heart emoji loaded after reload`
      );

      // GIF reply preview thumbnail.
      const gifReplyMsg = msgById(page, ctx.msgs.gifReply);
      await gifReplyMsg.waitFor({ timeout: 8000 });
      await waitImgLoaded(
        gifReplyMsg.locator('.msg-reply-preview img.msg-reply-thumb[alt="good1.gif"]'),
        `${label}: GIF reply thumbnail loaded after reload`
      );

      // Deleted emoji fallback + missing reaction placeholder.
      const goneMsg = msgById(page, ctx.msgs.gone);
      await goneMsg.waitFor({ timeout: 8000 });
      const missing = goneMsg.locator(`.emoji-missing[data-emoji-id="${goneId}"]`);
      await missing.waitFor({ timeout: 8000 });
      assertEqual(norm(await missing.innerText()), dictValue("en", "emoji.unavailable"), `${label}: deleted emoji fallback text after reload`);
      assertEqual(await missing.getAttribute("title"), dictValue("en", "emoji.unavailableTitle"), `${label}: deleted emoji fallback title after reload`);
      const goneReaction = await waitReaction(page, ctx.msgs.gone, `ce:${goneId}`, 1, `${label} reload`);
      assertEqual(await goneReaction.locator(".reaction-missing").count(), 1, `${label}: deleted emoji reaction shows missing placeholder`);
      assertEqual(norm(await goneReaction.locator(".reaction-missing").innerText()), "?", `${label}: missing reaction placeholder glyph`);

      // Small online GIF plays inline; large uploads stay gated after reload.
      const gifGood = gifBlock(page, ctx.msgs.gifGood1);
      await gifGood.waitFor({ timeout: 8000 });
      await waitUngated(gifGood, `${label}: small online GIF ungated after reload`);
      await waitImgLoaded(gifGood.locator(".msg-gif-btn img"), `${label}: gifGood1 img loaded after reload`);
      for (const [key, msgId, filename] of [
        ["gifBigUpload", ctx.msgs.gifBigUpload, "big-upload.gif"],
        ["gifBigPaste", ctx.msgs.gifBigPaste, "big-paste.gif"],
      ]) {
        const gif = gifBlock(page, msgId);
        await gif.waitFor({ timeout: 8000 });
        await waitGated(gif, `${label}: ${filename} (${key}) gated after reload`);
        assert(
          norm(await gif.locator(".msg-gif-static").innerText()).includes(dictValue("en", "gif.largeTapToPlay")),
          `${label}: ${filename} gated label after reload`
        );
        assertEqual(await gif.locator(".msg-gif-btn").count(), 0, `${label}: ${filename} has no inline animation before play after reload`);
      }

      // Deleted GIF message stays deleted after reload.
      const deleted = msgById(page, ctx.msgs.gifUpload);
      await deleted.waitFor({ timeout: 8000 });
      assert(((await deleted.getAttribute("class")) ?? "").includes("msg-is-deleted"), `${label}: deleted GIF message stays deleted after reload`);
      assertEqual(norm(await deleted.locator('.msg-deleted[role="note"]').innerText()), dictValue("en", "chat.deletedMessage"), `${label}: deleted label after reload`);
      assertEqual(await deleted.locator(".msg-gif").count(), 0, `${label}: deleted GIF not rendered after reload`);
    }

    await ctx.shot(ap, "17-reload-persistence");
    return "delete keeps attachment row non-orphan; storage byte counts exact; emoji/GIF/reaction/prefs state survives reload";
  });

  // ------------------------------------------------------------------ step 18
  await step(18, "Server restart without an online GIF provider: upload-only mode, persisted emojis/GIFs, new upload works", async () => {
    const nonMediaBefore = mock.log.filter((e) => !e.path.startsWith("/media/")).length;

    // Shut down the original server and every existing page context.
    for (const key of ["owner", "alice", "bob"]) {
      const c = ctx[key].context;
      try {
        if (!c.isClosed()) await c.close();
      } catch {
        // best-effort
      }
    }
    for (const c of ctx.extraContexts) {
      try {
        if (!c.isClosed()) await c.close();
      } catch {
        // best-effort
      }
    }
    await ctx.server.stop();

    const newPort = await getFreePort();
    const restarted = await startHeadlessServer({
      dataDir: ctx.dataDir,
      port: newPort,
      ownerUser: null,
      ownerPass: null,
      name: "Siow Emoji GIF E2E Server",
      maxUploadMb: 20,
      exe: TEST_SERVER_EXE,
      extraArgs: [],
    });
    ctx.server = restarted;
    const base2 = `http://127.0.0.1:${newPort}`;
    const login2 = await apiLogin(base2, ctx.ownerCreds.username, ctx.ownerCreds.password);
    const token2 = login2.token;
    assert(token2, "owner can log in after restart");

    // Fresh browser context with the pre-restart emoji-center prefs injected.
    const rctx = await ctx.browser.newContext({ viewport: { width: 1360, height: 900 }, locale: "en-US" });
    ctx.extraContexts.push(rctx);
    await rctx.addInitScript((raw) => {
      try {
        if (raw && localStorage.getItem("siow.emojiCenter.prefs.v1") == null) {
          localStorage.setItem("siow.emojiCenter.prefs.v1", raw);
        }
      } catch {
        // opaque origin before navigation
      }
    }, ctx.prefsRaw);
    const p = await newTrackedPage(rctx, "restart", ctx.tracker, ctx.logs);
    await loginViaUi(p, { webUrl: ctx.webUrl, baseUrl: base2, user: ctx.ownerCreds });

    // Persisted emoji library.
    const emojisRes = await apiJson(base2, "/api/emojis", { token: token2 });
    assertEqual(emojisRes.status, 200, `emojis API after restart: ${emojisRes.text}`);
    const emojiList = emojisRes.json.emojis ?? [];
    assertEqual(emojiList.length, 2, "two custom emojis persisted after restart");
    const heartDto = emojiList.find((e) => e.id === ctx.ids.heart);
    const partyDto = emojiList.find((e) => e.id === ctx.ids.party);
    assert(heartDto && heartDto.shortcode === "siow_love" && heartDto.enabled === true, "renamed heart emoji persisted enabled");
    assert(partyDto && partyDto.shortcode === "siow_party" && partyDto.enabled === true, "party emoji persisted enabled");

    // Persisted messages, attachments, reactions and deletion.
    const msgs2 = await apiMessages(base2, token2, ctx.generalId, 100);
    const apiById = (id) => msgs2.find((m) => m.id === id);
    const heart2 = apiById(ctx.msgs.heart);
    assert(heart2, "heart message persisted after restart");
    assertEqual(heart2.content, `<ce:${ctx.ids.heart}> typed`, "heart message content stable after restart");
    const party2 = apiById(ctx.msgs.party);
    assert(party2, "edited party message persisted after restart");
    assertEqual(party2.content, `<ce:${ctx.ids.heart}> edited party`, "edited message content persisted after restart");
    const partyR = (party2.reactions ?? []).find((r) => r.emoji === `ce:${ctx.ids.party}`);
    assert(partyR && partyR.count === 2, `custom reaction persisted after restart, got ${JSON.stringify(party2.reactions)}`);
    const bigPaste2 = apiById(ctx.msgs.gifBigPaste);
    assert(bigPaste2, "big-paste message persisted after restart");
    const bpAtt = (bigPaste2.attachments ?? []).find((a) => a.filename === "big-paste.gif");
    assert(bpAtt && bpAtt.mime === "image/gif", "big-paste GIF attachment persisted after restart");
    const good2 = apiById(ctx.msgs.gifGood1);
    assert(good2, "good1 GIF message persisted after restart");
    assertEqual(good2.content, "", "GIF message content remains empty after restart");
    assert((good2.attachments ?? []).some((a) => a.filename === "good1.gif"), "good1 attachment persisted after restart");
    const del2 = apiById(ctx.msgs.gifUpload);
    assert(del2 && Boolean(del2.deleted_at), "deleted message stays deleted after restart");
    assertEqual((del2.attachments ?? []).length, 0, "deleted message has no attachments after restart");

    // UI after restart.
    await openChannel(p, "general");
    await msgById(p, ctx.msgs.heart).waitFor({ timeout: 10000 });
    await waitCustomEmojiImg(p, ctx.msgs.heart, ctx.ids.heart, "siow_love", "restart heart");
    const partyUi = msgById(p, ctx.msgs.party);
    await partyUi.waitFor({ timeout: 8000 });
    await waitCustomEmojiImg(p, ctx.msgs.party, ctx.ids.heart, "siow_love", "restart edited");
    assert(norm(await partyUi.innerText()).includes("edited party"), "edited text rendered after restart");
    const partyRUi = await waitReaction(p, ctx.msgs.party, `ce:${ctx.ids.party}`, 2, "restart");
    await waitImgLoaded(partyRUi.locator("img.reaction-custom-img"), "party reaction image loaded after restart");
    const fireUi = await waitReaction(p, ctx.msgs.party, "🔥", 1, "restart");
    assertEqual(norm(await fireUi.locator(".reaction-emoji").innerText()), "🔥", "Unicode reaction rendered after restart");

    const goneUi = msgById(p, ctx.msgs.gone);
    await goneUi.waitFor({ timeout: 8000 });
    const missingUi = goneUi.locator(`.emoji-missing[data-emoji-id="${ctx.ids.gone}"]`);
    await missingUi.waitFor({ timeout: 8000 });
    assertEqual(norm(await missingUi.innerText()), dictValue("en", "emoji.unavailable"), "deleted emoji fallback after restart");

    const goodUi = gifBlock(p, ctx.msgs.gifGood1);
    await goodUi.waitFor({ timeout: 8000 });
    await waitUngated(goodUi, "small online GIF ungated after restart");
    await waitImgLoaded(goodUi.locator(".msg-gif-btn img"), "good1 img loaded after restart");
    for (const [key, msgId, filename] of [
      ["gifBigUpload", ctx.msgs.gifBigUpload, "big-upload.gif"],
      ["gifBigPaste", ctx.msgs.gifBigPaste, "big-paste.gif"],
    ]) {
      const gif = gifBlock(p, msgId);
      await gif.waitFor({ timeout: 8000 });
      await waitGated(gif, `${filename} (${key}) gated after restart`);
      assert(
        norm(await gif.locator(".msg-gif-static").innerText()).includes(dictValue("en", "gif.largeTapToPlay")),
        `${filename} gated label after restart`
      );
    }
    const delUi = msgById(p, ctx.msgs.gifUpload);
    await delUi.waitFor({ timeout: 8000 });
    assert(((await delUi.getAttribute("class")) ?? "").includes("msg-is-deleted"), "deleted GIF message stays deleted after restart");
    assertEqual(await delUi.locator(".msg-gif").count(), 0, "deleted GIF not rendered after restart");

    // Upload-only GIF panel.
    await openGifPicker(p);
    const pop = p.locator(SEL.picker);
    await pop.locator(".gif-provider-note").waitFor({ timeout: 5000 });
    assertEqual(norm(await pop.locator(".gif-provider-note").innerText()), dictValue("en", "gif.uploadOnlyNote"), "upload-only provider note");
    const unavailable = pop.locator(".gif-state.gif-unavailable[role='note']");
    await unavailable.waitFor({ timeout: 8000 });
    assertEqual(norm(await unavailable.locator("strong").innerText()), dictValue("en", "gif.unavailableTitle"), "unavailable title");
    assertEqual(norm(await unavailable.locator("span").innerText()), dictValue("en", "gif.unavailableBody"), "unavailable body");
    const recents = pop.locator(".gif-recents");
    await recents.waitFor({ timeout: 8000 });
    assertEqual(norm(await recents.locator("h4").innerText()), dictValue("en", "gif.recent"), "recents heading in upload-only mode");
    await waitFor(async () => (await recents.locator(".gif-tile").count()) === 4, "four recent GIFs restored after restart", 8000, 100);
    const recentTiles = recents.locator(".gif-tile");
    const recentMeta = await recentTiles.evaluateAll((els) =>
      els.map((e) => ({
        cls: e.getAttribute("class") ?? "",
        title: e.getAttribute("title") ?? "",
        aria: e.getAttribute("aria-label") ?? "",
      }))
    );
    const expectedTitleStarts = ["big-upload.gif (", "upload.gif (", "Synthetic Big (", "Synthetic Sparkle ("];
    const expectedUploaded = [true, true, false, false];
    for (let i = 0; i < 4; i++) {
      assert(recentMeta[i].title.startsWith(expectedTitleStarts[i]), `recent tile ${i} title starts with ${expectedTitleStarts[i]}, got: ${recentMeta[i].title}`);
      assertEqual(recentMeta[i].cls.includes("is-uploaded"), expectedUploaded[i], `recent tile ${i} is-uploaded class`);
      assert(recentMeta[i].cls.includes("is-recent"), `recent tile ${i} has is-recent class`);
    }
    assertEqual(
      recentMeta[0].aria,
      fillTemplate(dictValue("en", "gif.previewAria"), { title: "big-upload.gif" }),
      "uploaded recent tile aria-label"
    );
    assertEqual(
      recentMeta[3].aria,
      fillTemplate(dictValue("en", "gif.previewAria"), { title: "Synthetic Sparkle" }),
      "online recent tile aria-label"
    );
    await waitImgLoaded(recentTiles.nth(0).locator("img"), "big-upload recent tile img loaded after restart");
    await waitImgLoaded(recentTiles.nth(1).locator("img"), "upload recent tile img loaded after restart");

    // Enter in search does nothing online (stays unavailable, no provider call, no preview).
    const gifInput = pop.locator(".gif-search-input");
    await gifInput.fill("sparkle");
    await gifInput.press("Enter");
    await sleep(500);
    assertEqual(await pop.locator(".gif-state.gif-unavailable").count(), 1, "unavailable note remains after Enter search");
    assertEqual(await pop.locator(".gif-state.gif-loading").count(), 0, "no loading state in upload-only mode");
    assertEqual(await pop.locator(".gif-preview").count(), 0, "no preview opens from search in upload-only mode");
    assertEqual(mock.log.filter((e) => !e.path.startsWith("/media/")).length, nonMediaBefore, "no provider API request after restart");
    const restartMockReqs = tracker.requests.filter((r) => r.label === "restart" && r.url.includes(`127.0.0.1:${mock.port}`));
    for (const r of restartMockReqs) {
      let pathname = "";
      try {
        pathname = new URL(r.url).pathname;
      } catch {
        pathname = "";
      }
      assert(pathname.startsWith("/media/"), `restart browser only requests provider /media/* paths, got: ${r.url}`);
    }

    // Online recent tile: preview opens, Send fails localized without posting.
    await tileByTitle(recents, "Synthetic Sparkle").click();
    const onlinePrev = pop.locator('[data-gif-preview="online"]');
    await onlinePrev.waitFor({ timeout: 8000 });
    await waitImgLoaded(onlinePrev.locator(".gif-preview-media img"), "online recent preview image loads from mock media after restart");
    const beforeNoSend = await currentMaxMessageId(base2, token2, ctx.generalId);
    const sendBtn = onlinePrev.locator(".gif-send-btn");
    await waitFor(async () => !(await sendBtn.isDisabled()), "send button enabled before unconfigured ingest", 5000, 80);
    await sendBtn.click();
    const prevErr = onlinePrev.locator('.gif-preview-error[role="alert"]');
    await prevErr.waitFor({ timeout: 8000 });
    await waitFor(
      async () => (await prevErr.innerText()).includes(dictValue("en", "gif.errorNotConfigured")),
      "unconfigured online send shows localized error",
      8000,
      100
    );
    await waitFor(async () => !(await sendBtn.isDisabled()), "send button re-enabled after unconfigured error", 8000, 100);
    assertEqual(await pop.locator('[data-gif-preview="online"]').count(), 1, "online preview stays open after unconfigured error");
    assertEqual(await currentMaxMessageId(base2, token2, ctx.generalId), beforeNoSend, "unconfigured online GIF sends no message");
    await onlinePrev.locator(".gif-back-btn").click();
    await waitFor(async () => (await pop.locator(".gif-preview").count()) === 0, "back from online recent preview", 5000, 80);

    // Uploaded recent tile: reference-only preview with no Send button.
    await tileByTitle(recents, "big-upload.gif").click();
    const recentPrev = pop.locator('[data-gif-preview="recent-upload"]');
    await recentPrev.waitFor({ timeout: 8000 });
    assertEqual(norm(await recentPrev.locator(".gif-preview-title").innerText()), "big-upload.gif", "recent-upload preview title");
    assertEqual(norm(await recentPrev.locator(".gif-preview-hint").innerText()), dictValue("en", "gif.alreadySent"), "recent-upload already-sent hint");
    assertEqual(await recentPrev.locator(".gif-preview-actions button").count(), 1, "recent-upload preview has a single action");
    assertEqual(await recentPrev.locator(".gif-send-btn").count(), 0, "recent-upload preview has no send button");
    await waitImgLoaded(recentPrev.locator(".gif-preview-media img"), "recent-upload preview img loaded");
    await waitFor(
      async () => norm(await recentPrev.locator(".gif-preview-meta").innerText()).includes(`160 ${ARROW} 120`),
      "recent-upload preview decodes dimensions 160 × 120",
      8000,
      100
    );
    await recentPrev.locator(".gif-back-btn").click();
    await waitFor(async () => (await pop.locator(".gif-preview").count()) === 0, "back from recent-upload preview", 5000, 80);

    // API contract in upload-only mode.
    const searchRes = await apiJson(base2, "/api/gifs/search?q=sparkle", { token: token2 });
    assertEqual(searchRes.status, 200, `unconfigured search API status: ${searchRes.text}`);
    assertEqual(searchRes.json.configured, false, "search API configured false");
    assertEqual(searchRes.json.provider, null, "search API provider null");
    assert(Array.isArray(searchRes.json.results) && searchRes.json.results.length === 0, "search API results empty");
    const ingestRes = await apiJson(base2, "/api/gifs/ingest", { method: "POST", token: token2, body: { id: "good1" } });
    assertEqual(ingestRes.status, 503, `unconfigured ingest status 503: ${ingestRes.text}`);
    assert(
      ingestRes.text.includes("online GIF provider is not configured; you can still upload GIF files"),
      `unconfigured ingest message, got: ${ingestRes.text}`
    );

    await ctx.shot(p, "18-restart-upload-only");

    // New synthetic GIF upload still works with no provider configured.
    const restartGif = makeGif({
      width: 100,
      height: 70,
      frames: 2,
      colors: [
        [230, 60, 90],
        [40, 150, 220],
        [250, 210, 80],
        [90, 200, 130],
      ],
    });
    const beforeRestartUpload = await currentMaxMessageId(base2, token2, ctx.generalId);
    const chooserPromise = p.waitForEvent("filechooser", { timeout: 5000 }).catch(() => null);
    await pop.locator(".gif-upload-btn").click();
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles({ name: "restart.gif", mimeType: "image/gif", buffer: restartGif });
    } else {
      await pop.locator("[data-gif-upload-input]").setInputFiles({ name: "restart.gif", mimeType: "image/gif", buffer: restartGif });
    }
    const upPrev = pop.locator('[data-gif-preview="upload"]');
    await upPrev.waitFor({ timeout: 8000 });
    assertEqual(norm(await upPrev.locator(".gif-preview-title").innerText()), "restart.gif", "restart upload preview title");
    await waitFor(
      async () => norm(await upPrev.locator(".gif-preview-meta").innerText()).includes(`100 ${ARROW} 70`),
      "restart upload preview decodes 100 × 70",
      8000,
      100
    );
    await upPrev.locator(".gif-send-btn").click();
    await waitPickerClosed(p);
    const restartMsg = await waitNewMessage(base2, token2, ctx.generalId, beforeRestartUpload, (m) =>
      (m.attachments ?? []).some((a) => a.filename === "restart.gif")
    );
    ctx.msgs.gifRestart = restartMsg.id;
    assertEqual(restartMsg.content, "", "restart upload message content empty");
    assertEqual(restartMsg.attachments.length, 1, "restart upload has one attachment");
    const restartAtt = restartMsg.attachments[0];
    assertEqual(restartAtt.mime, "image/gif", "restart upload mime image/gif");
    assertEqual(restartAtt.size, restartGif.length, "restart upload stored full byte size");
    const restartGifUi = gifBlock(p, restartMsg.id);
    await restartGifUi.waitFor({ timeout: 10000 });
    await waitUngated(restartGifUi, "restart uploaded GIF rendered inline (not gated)");
    await waitImgLoaded(restartGifUi.locator(".msg-gif-btn img"), "restart uploaded GIF img loaded");
    assertEqual(norm(await restartGifUi.locator(".msg-gif-name").innerText()), "restart.gif", "restart uploaded GIF filename shown");

    // WS hello advertises no provider and no key material.
    const helloFrames = tracker.ws.filter((f) => f.label === "restart" && f.dir === "in" && f.payload.includes('"hello"'));
    assert(helloFrames.length >= 1, "restart page received WS hello");
    const hello = JSON.parse(helloFrames[helloFrames.length - 1].payload);
    assertEqual(hello.gif && hello.gif.configured, false, "WS hello gif.configured false after restart");
    assertEqual(hello.gif ? hello.gif.provider : "missing", null, "WS hello gif.provider null after restart");
    assertEqual(JSON.stringify(hello.gif).includes("key"), false, "WS hello gif carries no key material");

    ctx.restart = { page: p, context: rctx, base: base2, token: token2 };
    return "restarted server is upload-only: persisted emojis/GIFs, 4 recents, API 503, new upload posted + inline, WS hello false";
  });
}
