// Steps 10-14: online GIF search/preview/ingest, uploaded GIF flows (picker,
// drag & drop, clipboard paste), server validation, and large-GIF confirmations.
import {
  SEL,
  dictValue,
  fillTemplate,
  assert,
  assertEqual,
  waitFor,
  sleep,
  openChannel,
  setComposerText,
  clickSend,
  msgById,
  hoverMessage,
  openGifPicker,
  closePicker,
  pickerTab,
  currentMaxMessageId,
  waitNewMessage,
  apiMessages,
  pasteFileIntoComposer,
  pasteBase64IntoComposer,
  dragFileOverGifPanel,
  dropFileOnGifPanel,
  formatBytesEn,
} from "./helpers.mjs";
import { makeGif, makePng } from "./fixtures.mjs";

const ARROW = "\u00d7";

function tileByTitle(scope, title) {
  const aria = fillTemplate(dictValue("en", "gif.previewAria"), { title });
  return scope.locator('.gif-tile[aria-label="' + aria + '"]');
}

function mainSection(pop) {
  return pop.locator(".gif-content > .gif-section:not(.gif-recents)");
}

async function waitGifHeading(pop, headingKey, timeout = 15000) {
  const expected = dictValue("en", headingKey);
  await waitFor(
    async () => {
      if ((await pop.locator(".gif-state.gif-loading").count()) > 0) return false;
      const sec = mainSection(pop);
      if ((await sec.count()) === 0) return false;
      const h = (await sec.locator("h4").innerText()).trim();
      return h === expected;
    },
    `GIF section heading ${headingKey}`,
    timeout,
    120
  );
  return mainSection(pop);
}

async function waitImgLoaded(locator, message, timeout = 12000) {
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

async function waitTileImgLoaded(tile, message, timeout = 12000) {
  await waitImgLoaded(tile.locator("img"), message, timeout);
}

function searchEntries(mock) {
  return mock.log.filter((e) => e.path === "/search");
}

async function waitPickerClosed(page) {
  await page.waitForFunction(() => !document.querySelector(".emoji-center-pop"), null, { timeout: 10000 });
}

async function bobSeesGifMessage(ctx, messageId, filename, size) {
  const bp = ctx.bob.page;
  const msg = msgById(bp, messageId);
  await msg.waitFor({ timeout: 12000 });
  const gif = msg.locator(".msg-gif[data-gif-attachment]");
  await gif.waitFor({ timeout: 8000 });
  await waitImgLoaded(gif.locator(".msg-gif-btn img"), `Bob GIF img loaded for ${filename}`);
  assertEqual((await gif.locator(".msg-gif-name").innerText()).trim(), filename, `Bob GIF filename ${filename}`);
  assertEqual((await gif.locator(".msg-gif-size").innerText()).trim(), formatBytesEn(size), `Bob GIF size ${filename}`);
  return msg;
}

async function sendUploadedInPicker(ctx, page, pop, { name, buffer }) {
  await pop.locator("[data-gif-upload-input]").setInputFiles({ name, mimeType: "image/gif", buffer });
  const preview = pop.locator('[data-gif-preview="upload"]');
  await preview.waitFor({ timeout: 8000 });
  return preview;
}

export async function runGifSteps(ctx, step) {
  const { owner, alice, bob, base, mock, tracker } = ctx;
  const ap = alice.page;
  const bp = bob.page;
  const popA = () => ap.locator(SEL.picker);

  // Shared fixtures for the GIF steps (synthetic, unique colours per file).
  const uploadGif = makeGif({
    width: 120,
    height: 80,
    frames: 3,
    colors: [
      [200, 60, 120],
      [90, 200, 110],
      [250, 190, 50],
      [70, 140, 230],
    ],
  });
  ctx.buffers.uploadGif = uploadGif;
  const dropGif = makeGif({
    width: 64,
    height: 64,
    frames: 2,
    colors: [
      [20, 90, 180],
      [240, 230, 90],
      [200, 70, 160],
      [110, 210, 150],
    ],
  });
  const pasteGif = makeGif({
    width: 72,
    height: 54,
    frames: 2,
    colors: [
      [160, 110, 220],
      [250, 170, 80],
      [60, 190, 200],
      [220, 90, 110],
    ],
  });
  const bigGif = makeGif({
    width: 160,
    height: 120,
    frames: 2,
    commentBytes: 1_600_000,
    colors: [
      [30, 160, 150],
      [240, 120, 60],
      [120, 100, 240],
      [200, 220, 80],
    ],
  });
  ctx.buffers.bigGif = bigGif;
  assert(bigGif.length > 1_500_000 && bigGif.length < 15 * 1024 * 1024, `large synthetic GIF size sane (${bigGif.length})`);

  await step(10, "Online GIF tab: trending, provider filtering, server-side credentials, no key leakage", async () => {
    await openChannel(ap, "general");
    await openGifPicker(ap);
    const pop = popA();
    assertEqual(
      await pop.locator('[data-emoji-tab="gif"]').getAttribute("aria-selected"),
      "true",
      "GIF tab selected"
    );
    const searchInput = pop.locator(".gif-search-input");
    assertEqual(await searchInput.getAttribute("placeholder"), dictValue("en", "gif.searchPlaceholder"), "GIF search placeholder");
    const uploadBtn = pop.locator(".gif-upload-btn");
    assert((await uploadBtn.innerText()).includes(dictValue("en", "gif.upload")), "upload button label");
    assert(!(await uploadBtn.isDisabled()), "upload button enabled");
    assertEqual(await pop.locator("[data-gif-upload-input]").getAttribute("accept"), "image/gif,.gif", "upload accept attr");

    await waitGifHeading(pop, "gif.trending");
    const providerNote = pop.locator(".gif-provider-note");
    assertEqual(
      (await providerNote.innerText()).trim(),
      fillTemplate(dictValue("en", "gif.poweredBy"), { provider: "Giphy" }),
      "provider note"
    );

    const sec = mainSection(pop);
    const tiles = sec.locator(".gif-tile");
    await waitFor(async () => (await tiles.count()) === 3, "three filtered trending tiles", 5000, 100);
    const labels = await tiles.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
    const expectedLabels = ["Synthetic Sparkle", "Synthetic Waves", "Synthetic Big"].map((title) =>
      fillTemplate(dictValue("en", "gif.previewAria"), { title })
    );
    assertEqual(labels.join("|"), expectedLabels.join("|"), "trending tile order/labels");
    const titles = await tiles.evaluateAll((els) => els.map((e) => e.getAttribute("title")));
    assertEqual(
      titles[0],
      `Synthetic Sparkle (160 ${ARROW} 120)`,
      "tile title carries dimensions"
    );
    assertEqual(titles[2], `Synthetic Big (900 ${ARROW} 900)`, "big tile title carries dimensions");
    for (const bad of ["Evil Host", "Bad Id", "No Dims", "Wrong Port"]) {
      assert(!labels.some((l) => l && l.includes(bad)), `filtered item ${bad} must not be listed`);
    }
    const gridHtml = await sec.locator(".gif-grid").innerHTML();
    assert(!gridHtml.includes("evil.example"), "no evil.example URL reaches the browser");
    assert(!gridHtml.includes("127.0.0.1:1/"), "no wrong-port URL reaches the browser");
    for (let i = 0; i < 3; i++) {
      await waitTileImgLoaded(tiles.nth(i), `trending tile ${i} img loaded`);
    }

    // Server-side provider calls carry the API key and the server UA.
    const apiCalls = mock.log.filter((e) => e.path === "/trending" || e.path === "/search" || e.path.startsWith("/gifs/"));
    const trendingCalls = mock.log.filter((e) => e.path === "/trending");
    assert(trendingCalls.length >= 1, "mock provider received /trending");
    assert(apiCalls.every((e) => e.hasApiKey), "all provider API calls carry api_key");
    assert(
      apiCalls.every((e) => e.userAgent.startsWith("Siow/")),
      "all provider API calls use the Siow server user-agent"
    );
    assert(
      apiCalls.every((e) => decodeURIComponent(e.queryRedacted).includes("api_key=[redacted]")),
      "mock log shows redacted api_key query param"
    );
    assert(!JSON.stringify(mock.log).includes("test-gif-key"), "mock log never stores the raw key");

    // Browser never talks to provider API endpoints and never sees the key.
    const mockRequests = tracker.requests.filter((r) => r.url.includes(`127.0.0.1:${mock.port}`));
    assert(mockRequests.length >= 3, "browser loaded preview media from provider CDN origin");
    assert(
      mockRequests.every((r) => new URL(r.url).pathname.startsWith("/media/")),
      "browser only requests provider /media/* paths"
    );
    const leaks = tracker.requests.filter((r) => {
      if (r.url.includes("test-gif-key") || /[?&]api_key=/.test(r.url)) return true;
      try {
        const u = new URL(r.url);
        const isMock = u.hostname === "127.0.0.1" && u.port === String(mock.port);
        if (isMock && !u.pathname.startsWith("/media/")) return true;
        // Provider API paths are root-level; do not confuse them with our own /api/gifs/* API.
        return /^\/(trending|search|gifs\/)/.test(u.pathname);
      } catch {
        return false;
      }
    });
    assertEqual(leaks.length, 0, "no browser request to provider API endpoints or with api_key");
    const wsLeaks = tracker.ws.filter((f) => f.payload.includes("test-gif-key") || f.payload.includes("api_key"));
    assertEqual(wsLeaks.length, 0, "no API key in any WebSocket frame");
    const helloFrames = tracker.ws.filter((f) => f.label === "alice" && f.dir === "in" && f.payload.includes('"hello"'));
    assert(helloFrames.length >= 1, "Alice received WS hello");
    const hello = JSON.parse(helloFrames[0].payload);
    assertEqual(hello.gif.configured, true, "hello.gif.configured");
    assertEqual(hello.gif.provider, "giphy", "hello.gif.provider");
    assertEqual(JSON.stringify(hello.gif).includes("key"), false, "hello.gif contains no key material");

    await ctx.shot(ap, "10-gif-trending");
    return "3 filtered trending tiles; provider calls server-side with key + Siow UA; no key or API call leaked to browser/WS";
  });

  await step(11, "GIF search: immediate Enter search, empty, invalid response, rate limit, unavailable, clear to trending", async () => {
    const pop = popA();
    const input = pop.locator(".gif-search-input");

    // "sparkle" with Enter triggers an immediate search.
    const beforeSparkle = searchEntries(mock).length;
    await input.fill("sparkle");
    await input.press("Enter");
    await waitFor(async () => searchEntries(mock).length > beforeSparkle, "search request for sparkle fired", 5000, 50);
    await waitGifHeading(pop, "gif.results");
    const sparkleTile = tileByTitle(mainSection(pop), "Search Sparkle");
    await sparkleTile.waitFor({ timeout: 8000 });
    await tileByTitle(mainSection(pop), "Search Shine").waitFor({ timeout: 8000 });
    await waitTileImgLoaded(sparkleTile, "search result tile img loaded");
    assertEqual(await mainSection(pop).locator(".gif-tile").count(), 2, "two search results");
    const sparkleReq = searchEntries(mock).filter((e) => e.q === "sparkle");
    assert(sparkleReq.length >= 1, "mock received q=sparkle");
    assert(sparkleReq.every((e) => e.hasApiKey && e.userAgent.startsWith("Siow/")), "search call carries key + server UA");
    // Let the debounced duplicate for the same query settle before the next query.
    await sleep(700);
    await waitGifHeading(pop, "gif.results");
    await tileByTitle(mainSection(pop), "Search Sparkle").waitFor({ timeout: 8000 });

    // "empty" (debounced search, no Enter).
    let before = searchEntries(mock).length;
    await input.fill("empty");
    await waitFor(async () => searchEntries(mock).length > before, "search request for empty fired", 5000, 50);
    const emptyState = pop.locator(".gif-state.gif-empty[role='status']");
    await emptyState.waitFor({ timeout: 8000 });
    assertEqual((await emptyState.innerText()).trim(), dictValue("en", "gif.empty"), "empty state text");
    assertEqual((await emptyState.getAttribute("role")), "status", "empty state role");
    assertEqual(await mainSection(pop).locator(".gif-tile").count(), 0, "no tiles in empty state");
    assertEqual(
      (await mainSection(pop).locator("h4").innerText()).trim(),
      dictValue("en", "gif.results"),
      "results heading with empty state"
    );

    // "invalid" -> invalid provider response.
    before = searchEntries(mock).length;
    await input.fill("invalid");
    await waitFor(async () => searchEntries(mock).length > before, "search request for invalid fired", 5000, 50);
    const errorState = pop.locator(".gif-state.gif-error[role='alert']");
    await errorState.waitFor({ timeout: 8000 });
    await waitFor(
      async () => (await errorState.innerText()).includes(dictValue("en", "gif.errorInvalidResponse")),
      "invalid response error message",
      8000,
      100
    );
    const retryBtn = errorState.locator("button");
    assert((await retryBtn.innerText()).includes(dictValue("en", "gif.retry")), "retry button labelled");
    assertEqual(await pop.locator(".gif-provider-note").count(), 1, "provider note remains visible in error state");

    // "ratelimit" -> localized rate-limit message.
    before = searchEntries(mock).length;
    await input.fill("ratelimit");
    await waitFor(async () => searchEntries(mock).length > before, "search request for ratelimit fired", 5000, 50);
    await waitFor(
      async () => (await errorState.innerText()).includes(dictValue("en", "gif.errorRateLimit")),
      "rate limit error message",
      8000,
      100
    );

    // "unavailable" -> upstream failure + working retry button (retry re-queries provider).
    before = searchEntries(mock).length;
    await input.fill("unavailable");
    await waitFor(async () => searchEntries(mock).length > before, "search request for unavailable fired", 5000, 50);
    await waitFor(
      async () => (await errorState.innerText()).includes(dictValue("en", "gif.errorUnavailable")),
      "unavailable error message",
      8000,
      100
    );
    const beforeRetry = searchEntries(mock).length;
    await errorState.locator("button").click();
    await waitFor(
      async () => searchEntries(mock).filter((e) => e.q === "unavailable").length >= 2,
      "retry button re-queries the provider",
      8000,
      100
    );
    assert(searchEntries(mock).length > beforeRetry, "retry issued a new search request");
    await waitFor(
      async () => (await errorState.innerText()).includes(dictValue("en", "gif.errorUnavailable")),
      "unavailable error persists after retry",
      8000,
      100
    );

    // Clear search -> back to trending.
    await pop.locator(".gif-search .emoji-search-clear").click();
    assertEqual(await input.inputValue(), "", "search input cleared");
    await waitGifHeading(pop, "gif.trending");
    await waitFor(async () => (await mainSection(pop).locator(".gif-tile").count()) === 3, "trending restored after clear", 8000, 100);
    await ctx.shot(ap, "11-gif-search");
    return "sparkle results, empty, invalid-response, rate-limit, unavailable + retry, clear-to-trending verified";
  });

  await step(12, "Online GIF preview, ingest/send, lightbox, recent GIFs, reply preview, large-result confirmation", async () => {
    const pop = popA();
    // Currently showing trending (from step 11). Pick "Synthetic Sparkle".
    const sec = mainSection(pop);
    const tile = tileByTitle(sec, "Synthetic Sparkle");
    await tile.waitFor({ timeout: 8000 });
    await tile.click();
    let preview = pop.locator('.gif-preview[data-gif-preview="online"]');
    await preview.waitFor({ timeout: 8000 });
    assertEqual((await preview.locator(".gif-preview-title").innerText()).trim(), "Synthetic Sparkle", "preview title");
    const metaText = (await preview.locator(".gif-preview-meta").innerText()).replace(/\s+/g, " ").trim();
    assert(metaText.includes("Giphy"), `preview meta names provider, got: ${metaText}`);
    assert(metaText.includes(`160 ${ARROW} 120`), `preview meta shows dimensions, got: ${metaText}`);
    assertEqual(
      (await preview.locator(".gif-preview-hint").innerText()).trim(),
      dictValue("en", "gif.previewHint"),
      "preview hint"
    );
    assert((await preview.locator(".gif-send-btn").innerText()).includes(dictValue("en", "gif.send")), "send button label");
    assert((await preview.locator(".gif-back-btn").innerText()).includes(dictValue("en", "gif.back")), "back button label");
    await waitImgLoaded(preview.locator(".gif-preview-media img"), "online preview img loaded");
    assertEqual(mock.countPath("/gifs/good1"), 0, "no provider /gifs call before sending");

    // Back returns to the tile grid; re-open the same preview.
    await preview.locator(".gif-back-btn").click();
    await waitFor(async () => (await pop.locator(".gif-preview").count()) === 0, "back closes preview", 5000, 80);
    await waitGifHeading(pop, "gif.trending");
    await tileByTitle(mainSection(pop), "Synthetic Sparkle").click();
    preview = pop.locator('.gif-preview[data-gif-preview="online"]');
    await preview.waitFor({ timeout: 8000 });

    // Send -> server ingests the GIF as a real attachment, message has no text.
    const before = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await preview.locator(".gif-send-btn").click();
    await waitPickerClosed(ap);
    const msg = await waitNewMessage(base, owner.token, ctx.generalId, before, (m) =>
      (m.attachments ?? []).some((a) => a.filename === "good1.gif")
    );
    ctx.msgs.gifGood1 = msg.id;
    assertEqual(msg.content, "", "online GIF message has empty text content");
    assertEqual(msg.attachments.length, 1, "one GIF attachment");
    const att = msg.attachments[0];
    assertEqual(att.filename, "good1.gif", "ingested attachment filename");
    assertEqual(att.mime, "image/gif", "ingested attachment mime");
    assert(att.size > 0 && att.url.startsWith("/api/files/"), "ingested attachment stored via attachment system");
    ctx.sizes = ctx.sizes || {};
    ctx.sizes.good1 = att.size;
    await waitFor(async () => mock.countPath("/gifs/good1") === 1, "provider /gifs/good1 called exactly once", 5000, 100);
    const serverMediaFetch = mock.log.filter(
      (e) => e.path === "/media/trend1.gif" && e.userAgent.startsWith("Siow/")
    );
    assert(serverMediaFetch.length >= 1, "server fetched GIF bytes with the Siow user-agent");
    assert(JSON.stringify(mock.log).includes("test-gif-key") === false, "mock log keeps key redacted after ingest");

    // Bob receives it as a regular inline GIF message.
    const bobMsg = await bobSeesGifMessage(ctx, msg.id, "good1.gif", att.size);
    assertEqual(await bobMsg.locator(".msg-gif.is-gated").count(), 0, "small online GIF is not gated");

    // Lightbox opens on click and closes with Escape.
    await msgById(ap, msg.id).locator(".msg-gif-btn").click();
    const lightbox = ap.locator('.lightbox[role="dialog"]');
    await lightbox.waitFor({ timeout: 5000 });
    assertEqual((await lightbox.locator(".lightbox-name").innerText()).trim(), "good1.gif", "lightbox file name");
    await waitImgLoaded(lightbox.locator(".lightbox-img"), "lightbox image loaded");
    await ap.keyboard.press("Escape");
    await waitFor(async () => (await ap.locator(".lightbox").count()) === 0, "Escape closes lightbox", 5000, 80);

    // Recents: reopening the GIF tab lists the used online GIF.
    await openGifPicker(ap);
    const pop2 = popA();
    await waitGifHeading(pop2, "gif.trending");
    const recents = pop2.locator(".gif-recents");
    await recents.waitFor({ timeout: 8000 });
    assertEqual((await recents.locator("h4").innerText()).trim(), dictValue("en", "gif.recent"), "recents heading");
    const recentOnline = tileByTitle(recents, "Synthetic Sparkle");
    await recentOnline.waitFor({ timeout: 5000 });
    assert((await recentOnline.getAttribute("class")).includes("is-recent"), "recent tile marked is-recent");
    assert(!(await recentOnline.getAttribute("class")).includes("is-uploaded"), "online recent not marked uploaded");
    assertEqual(await recents.locator(".gif-tile").count(), 1, "one recent GIF after first send");
    await closePicker(ap);

    // Reply to the GIF message: banner shows "GIF attachment", message preview renders a thumbnail.
    const target = await hoverMessage(ap, msg.id);
    const replyBtn = target.locator(`.msg-actions button[aria-label="${dictValue("en", "chat.reply")}"]`);
    await replyBtn.waitFor({ state: "visible", timeout: 5000 });
    await replyBtn.click();
    const banner = ap.locator(".composer-banner.reply");
    await banner.waitFor({ timeout: 5000 });
    assert(
      (await banner.innerText()).includes(dictValue("en", "gif.replyPreview")),
      "reply banner shows GIF attachment label for attachment-only message"
    );
    const beforeReply = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await setComposerText(ap, "replying to gif");
    await clickSend(ap);
    const replyMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeReply, (m) => m.content === "replying to gif");
    ctx.msgs.gifReply = replyMsg.id;
    assertEqual(replyMsg.reply_to_id, msg.id, "reply targets the GIF message");
    assert(replyMsg.reply_preview, "reply_preview present");
    assertEqual(replyMsg.reply_preview.attachments[0].filename, "good1.gif", "reply_preview carries GIF attachment");
    const bobReply = msgById(bp, replyMsg.id);
    await bobReply.waitFor({ timeout: 10000 });
    const prev = bobReply.locator(".msg-reply-preview");
    await prev.waitFor({ timeout: 5000 });
    assertEqual((await prev.locator(".msg-reply-author").innerText()).trim(), "Alice", "reply preview author on Bob");
    const thumb = prev.locator(".msg-reply-thumb");
    await waitImgLoaded(thumb, "reply preview GIF thumbnail loaded");
    assertEqual(await thumb.getAttribute("alt"), "good1.gif", "reply thumbnail alt");

    // Large online result requires confirmation, and no provider call happens before confirming.
    await openGifPicker(ap);
    const pop3 = popA();
    await waitGifHeading(pop3, "gif.trending");
    const bigTile = tileByTitle(mainSection(pop3), "Synthetic Big");
    await bigTile.waitFor({ timeout: 8000 });
    await bigTile.click();
    const bigPrev = pop3.locator('.gif-preview[data-gif-preview="online"]');
    await bigPrev.waitFor({ timeout: 8000 });
    assertEqual((await bigPrev.locator(".gif-preview-title").innerText()).trim(), "Synthetic Big", "large preview title");
    assertEqual(await bigPrev.locator(".gif-preview-warning").count(), 0, "no large warning before first click");
    assertEqual(
      (await bigPrev.locator(".gif-preview-hint").innerText()).trim(),
      dictValue("en", "gif.previewHint"),
      "large preview hint before confirm"
    );
    assert((await bigPrev.locator(".gif-send-btn").innerText()).includes(dictValue("en", "gif.send")), "initial button is Send");
    const beforeBig = await currentMaxMessageId(base, owner.token, ctx.generalId);
    assertEqual(mock.countPath("/gifs/big1"), 0, "no /gifs/big1 call before confirmation");
    await bigPrev.locator(".gif-send-btn").click();
    const warn = bigPrev.locator(".gif-preview-warning[role='alert']");
    await warn.waitFor({ timeout: 5000 });
    assertEqual(
      (await warn.innerText()).trim(),
      fillTemplate(dictValue("en", "gif.largeOnlineWarning"), { dimensions: `900 ${ARROW} 900` }),
      "large online warning text"
    );
    assert((await bigPrev.locator(".gif-send-btn").innerText()).includes(dictValue("en", "gif.confirmSend")), "button becomes Confirm and send");
    assertEqual(await bigPrev.locator(".gif-preview-hint").count(), 0, "hint replaced by warning");
    await sleep(450);
    assertEqual(mock.countPath("/gifs/big1"), 0, "still no /gifs/big1 call after first (confirmation) click");
    assertEqual(await currentMaxMessageId(base, owner.token, ctx.generalId), beforeBig, "no message posted before confirmation");
    await bigPrev.locator(".gif-send-btn").click();
    await waitPickerClosed(ap);
    const bigMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeBig, (m) =>
      (m.attachments ?? []).some((a) => a.filename === "big1.gif")
    );
    ctx.msgs.gifBig = bigMsg.id;
    assertEqual(bigMsg.content, "", "large online GIF message content empty");
    assertEqual(bigMsg.attachments[0].mime, "image/gif", "big1 mime");
    ctx.sizes.big1 = bigMsg.attachments[0].size;
    await waitFor(async () => mock.countPath("/gifs/big1") === 1, "exactly one /gifs/big1 call after confirm", 5000, 100);
    await bobSeesGifMessage(ctx, bigMsg.id, "big1.gif", bigMsg.attachments[0].size);

    // Recents now include both online GIFs, most recent first.
    await openGifPicker(ap);
    const pop4 = popA();
    await waitGifHeading(pop4, "gif.trending");
    const recents2 = pop4.locator(".gif-recents");
    await recents2.waitFor({ timeout: 8000 });
    const recentTitles = await recents2.locator(".gif-tile").evaluateAll((els) => els.map((e) => e.getAttribute("title")));
    assertEqual(recentTitles.length, 2, "two recent GIFs");
    assert(recentTitles[0].startsWith("Synthetic Big"), `most recent GIF first, got ${recentTitles.join(" | ")}`);
    assert(recentTitles[1].startsWith("Synthetic Sparkle"), `older recent GIF second, got ${recentTitles.join(" | ")}`);
    await ctx.shot(ap, "12-gif-online");
    await closePicker(ap);
    return "online preview -> ingest attachment (empty content), lightbox, recents, GIF reply preview, large confirm gating verified";
  });

  await step(13, "Uploaded GIF: picker preview/send, invalid type, fake GIF server rejection, drag & drop, clipboard paste", async () => {
    // --- Upload from the GIF picker ----------------------------------------
    await openGifPicker(ap);
    let pop = popA();
    await waitGifHeading(pop, "gif.trending");
    assertEqual(await pop.locator(".gif-recents .gif-tile").count(), 2, "recents still visible alongside trending");
    let preview = await sendUploadedInPicker(ctx, ap, pop, { name: "upload.gif", buffer: uploadGif });
    await waitFor(async () => (await preview.locator(".gif-preview-title").innerText()).trim() === "upload.gif", "upload preview title", 5000, 80);
    await waitFor(
      async () => (await preview.locator(".gif-preview-meta").innerText()).includes(`120 ${ARROW} 80`),
      "upload preview dims decoded from file",
      8000,
      100
    );
    const upMeta = (await preview.locator(".gif-preview-meta").innerText()).replace(/\s+/g, " ").trim();
    assert(upMeta.includes(dictValue("en", "gif.uploadedLabel")), `upload meta label, got: ${upMeta}`);
    assert(upMeta.includes(formatBytesEn(uploadGif.length)), `upload meta size ${formatBytesEn(uploadGif.length)}, got: ${upMeta}`);
    assertEqual((await preview.locator(".gif-preview-hint").innerText()).trim(), dictValue("en", "gif.previewHint"), "upload hint");
    assert((await preview.locator(".gif-send-btn").innerText()).includes(dictValue("en", "gif.send")), "upload send label");
    assertEqual(await preview.locator(".gif-preview-warning").count(), 0, "small upload has no warning");
    const beforeUp = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await preview.locator(".gif-send-btn").click();
    await waitPickerClosed(ap);
    const upMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeUp, (m) =>
      (m.attachments ?? []).some((a) => a.filename === "upload.gif")
    );
    ctx.msgs.gifUpload = upMsg.id;
    assertEqual(upMsg.content, "", "uploaded GIF message content empty");
    assertEqual(upMsg.attachments.length, 1, "one attachment");
    assertEqual(upMsg.attachments[0].filename, "upload.gif", "upload keeps original filename");
    assertEqual(upMsg.attachments[0].mime, "image/gif", "upload mime image/gif");
    assertEqual(upMsg.attachments[0].size, uploadGif.length, "upload stored full byte size");
    ctx.sizes.upload = upMsg.attachments[0].size;
    await bobSeesGifMessage(ctx, upMsg.id, "upload.gif", uploadGif.length);

    // --- Invalid type rejected before preview ------------------------------
    await openGifPicker(ap);
    pop = popA();
    await waitGifHeading(pop, "gif.trending");
    await pop.locator("[data-gif-upload-input]").setInputFiles({
      name: "bad.png",
      mimeType: "image/png",
      buffer: makePng({ width: 32, height: 32, rgb: [15, 25, 35] }),
    });
    const pickErr = pop.locator(".gif-pick-error[role='alert']");
    await pickErr.waitFor({ timeout: 5000 });
    assertEqual((await pickErr.innerText()).replace(/\s+/g, " ").trim(), dictValue("en", "gif.uploadInvalidType"), "invalid type message");
    assertEqual(await pop.locator(".gif-preview").count(), 0, "no preview for non-GIF file");

    // --- File named .gif with PNG bytes: client previews, server rejects ----
    const beforeFake = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await pop.locator("[data-gif-upload-input]").setInputFiles({
      name: "fake.gif",
      mimeType: "image/gif",
      buffer: makePng({ width: 48, height: 48, rgb: [77, 33, 99] }),
    });
    preview = pop.locator('.gif-preview[data-gif-preview="upload"]');
    await preview.waitFor({ timeout: 8000 });
    assertEqual((await preview.locator(".gif-preview-title").innerText()).trim(), "fake.gif", "fake gif preview title");
    await waitFor(async () => (await pickErr.count()) === 0, "pick error cleared when a valid-looking preview opens", 5000, 80);
    await preview.locator(".gif-send-btn").click();
    const prevErr = preview.locator(".gif-preview-error[role='alert']");
    await prevErr.waitFor({ timeout: 10000 });
    assert(
      (await prevErr.innerText()).includes(dictValue("en", "gif.errorInvalidFile")),
      `fake GIF shows invalid file error, got: ${await prevErr.innerText()}`
    );
    assertEqual(await pop.locator(".gif-preview").count(), 1, "preview stays open after server rejection");
    await waitFor(async () => !(await preview.locator(".gif-send-btn").isDisabled()), "send button re-enabled after error", 8000, 100);
    await sleep(250);
    assertEqual(await currentMaxMessageId(base, owner.token, ctx.generalId), beforeFake, "no message created for rejected fake GIF");
    await preview.locator(".gif-back-btn").click();
    await waitFor(async () => (await pop.locator(".gif-preview").count()) === 0, "back to list after rejection", 5000, 80);
    await waitGifHeading(pop, "gif.trending");

    // --- Drag & drop onto the GIF panel ------------------------------------
    await dragFileOverGifPanel(ap, { bytes: dropGif, name: "dropped.gif", mimeType: "image/gif" });
    const dropHint = pop.locator(".gif-drop-hint");
    await dropHint.waitFor({ timeout: 5000 });
    assert((await dropHint.textContent()).includes(dictValue("en", "gif.dropHint")), "drop hint text");
    await dropFileOnGifPanel(ap, { bytes: dropGif, name: "dropped.gif", mimeType: "image/gif" });
    preview = pop.locator('.gif-preview[data-gif-preview="upload"]');
    await preview.waitFor({ timeout: 8000 });
    assertEqual((await preview.locator(".gif-preview-title").innerText()).trim(), "dropped.gif", "dropped GIF preview title");
    await waitFor(async () => (await pop.locator(".gif-drop-hint").count()) === 0, "drop hint cleared after drop", 5000, 80);
    await preview.locator(".gif-back-btn").click();
    await waitFor(async () => (await pop.locator(".gif-preview").count()) === 0, "back after drop preview", 5000, 80);
    await closePicker(ap);

    // --- Clipboard paste into the composer ---------------------------------
    await setComposerText(ap, "");
    await pasteFileIntoComposer(ap, { bytes: pasteGif, name: "pasted.gif", mimeType: "image/gif" });
    const chipName = ap.locator(".composer-attachments .att-chip:not(.upload) .att-chip-name");
    await waitFor(async () => {
      const n = await chipName.count();
      if (n === 0) return false;
      const txt = (await chipName.first().innerText()).trim();
      return txt === "pasted.gif" && (await ap.locator(".composer-attachments .att-chip.upload").count()) === 0;
    }, "pasted GIF uploaded into composer pending attachment", 15000, 120);
    assertEqual((await chipName.first().innerText()).trim(), "pasted.gif", "pending chip filename");
    const beforePaste = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await clickSend(ap);
    const pasteMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforePaste, (m) =>
      (m.attachments ?? []).some((a) => a.filename === "pasted.gif")
    );
    ctx.msgs.gifPasted = pasteMsg.id;
    assertEqual(pasteMsg.content, "", "pasted GIF message content empty");
    assertEqual(pasteMsg.attachments.length, 1, "pasted attachment count");
    assertEqual(pasteMsg.attachments[0].mime, "image/gif", "pasted mime image/gif");
    assertEqual(pasteMsg.attachments[0].size, pasteGif.length, "pasted size");
    ctx.sizes.pasted = pasteGif.length;
    await waitFor(async () => (await ap.locator(".composer-attachments .att-chip").count()) === 0, "composer attachments cleared after send", 5000, 100);
    await bobSeesGifMessage(ctx, pasteMsg.id, "pasted.gif", pasteGif.length);
    await ctx.shot(ap, "13-gif-upload");
    return "upload preview/send, invalid type, server rejection of fake GIF, drag & drop preview, paste-to-composer send verified";
  });

  await step(14, "Large uploaded GIF: picker confirmation, gated message with click-to-play, composer-banner confirmation", async () => {
    // --- Picker upload confirmation ----------------------------------------
    await openGifPicker(ap);
    const pop = popA();
    await waitGifHeading(pop, "gif.trending");
    const preview = await sendUploadedInPicker(ctx, ap, pop, { name: "big-upload.gif", buffer: bigGif });
    await waitFor(async () => (await preview.locator(".gif-preview-title").innerText()).trim() === "big-upload.gif", "big upload preview title", 5000, 80);
    await waitFor(
      async () => (await preview.locator(".gif-preview-meta").innerText()).includes(`160 ${ARROW} 120`),
      "big upload preview dims",
      8000,
      100
    );
    assertEqual(await preview.locator(".gif-preview-warning").count(), 0, "no warning before first click");
    assertEqual((await preview.locator(".gif-preview-hint").innerText()).trim(), dictValue("en", "gif.previewHint"), "hint before confirm");
    assert((await preview.locator(".gif-send-btn").innerText()).includes(dictValue("en", "gif.send")), "first click says Send");
    const beforeBigUp = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await preview.locator(".gif-send-btn").click();
    const warn = preview.locator(".gif-preview-warning[role='alert']");
    await warn.waitFor({ timeout: 5000 });
    assertEqual(
      (await warn.innerText()).trim(),
      fillTemplate(dictValue("en", "gif.largeWarning"), { size: formatBytesEn(bigGif.length) }),
      "large upload warning text"
    );
    assert((await preview.locator(".gif-send-btn").innerText()).includes(dictValue("en", "gif.confirmSend")), "button becomes Confirm and send");
    assertEqual(await preview.locator(".gif-preview-hint").count(), 0, "hint replaced by warning");
    await sleep(400);
    assertEqual(await currentMaxMessageId(base, owner.token, ctx.generalId), beforeBigUp, "large upload not sent on first click");
    assertEqual(await pop.locator(".gif-preview").count(), 1, "preview stays open awaiting confirm");
    await preview.locator(".gif-send-btn").click();
    await waitPickerClosed(ap);
    const bigUpMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeBigUp, (m) =>
      (m.attachments ?? []).some((a) => a.filename === "big-upload.gif")
    );
    ctx.msgs.gifBigUpload = bigUpMsg.id;
    assertEqual(bigUpMsg.content, "", "big upload message content empty");
    assertEqual(bigUpMsg.attachments[0].mime, "image/gif", "big upload mime");
    assertEqual(bigUpMsg.attachments[0].size, bigGif.length, "big upload size");
    ctx.sizes.bigUpload = bigGif.length;

    // --- Gated rendering on Bob, click-to-play -----------------------------
    const bobMsg = msgById(bp, bigUpMsg.id);
    await bobMsg.waitFor({ timeout: 12000 });
    const bobGif = bobMsg.locator(".msg-gif[data-gif-attachment]");
    await bobGif.waitFor({ timeout: 8000 });
    assert((await bobGif.getAttribute("class")).includes("is-gated"), "large GIF message is gated on Bob");
    const staticBlock = bobGif.locator(".msg-gif-static");
    await staticBlock.waitFor({ timeout: 5000 });
    assert((await staticBlock.innerText()).includes(dictValue("en", "gif.largeTapToPlay")), "gated text mentions large GIF tap to load");
    assertEqual(await bobGif.locator(".msg-gif-btn").count(), 0, "no inline animated image before play");
    assertEqual((await bobGif.locator(".msg-gif-name").innerText()).trim(), "big-upload.gif", "gated msg filename");
    assertEqual((await bobGif.locator(".msg-gif-size").innerText()).trim(), formatBytesEn(bigGif.length), "gated msg size");
    const playBtn = bobGif.locator(".msg-gif-play");
    assert((await playBtn.innerText()).includes(dictValue("en", "gif.showAnimation")), "play button label");
    await playBtn.click();
    await waitFor(async () => (await bobGif.locator(".msg-gif.is-gated").count()) === 0, "Bob gating removed after play", 8000, 100);
    await waitImgLoaded(bobGif.locator(".msg-gif-btn img"), "Bob gated GIF image loaded after play");

    // Alice's own large upload is gated too.
    const aliceGif = msgById(ap, bigUpMsg.id).locator(".msg-gif[data-gif-attachment]");
    await aliceGif.waitFor({ timeout: 8000 });
    assert((await aliceGif.getAttribute("class")).includes("is-gated"), "large GIF message is gated on Alice");
    await aliceGif.locator(".msg-gif-play").click();
    await waitFor(async () => (await aliceGif.locator(".msg-gif.is-gated").count()) === 0, "Alice gating removed after play", 8000, 100);
    await waitImgLoaded(aliceGif.locator(".msg-gif-btn img"), "Alice gated GIF image loaded after play");
    // The image opens the lightbox like any other GIF.
    await aliceGif.locator(".msg-gif-btn").click();
    await ap.locator('.lightbox[role="dialog"] .lightbox-name:text-is("big-upload.gif")').waitFor({ timeout: 5000 });
    await waitImgLoaded(ap.locator(".lightbox-img"), "lightbox shows large GIF");
    await ap.keyboard.press("Escape");
    await waitFor(async () => (await ap.locator(".lightbox").count()) === 0, "Escape closes large GIF lightbox", 5000, 80);

    // --- Large GIF attached from the composer (clipboard paste) ------------
    await setComposerText(ap, "");
    await pasteBase64IntoComposer(ap, { base64: bigGif.toString("base64"), name: "big-paste.gif", mimeType: "image/gif" });
    const chipName = ap.locator(".composer-attachments .att-chip:not(.upload) .att-chip-name");
    await waitFor(async () => {
      const n = await chipName.count();
      if (n === 0) return false;
      const okName = (await chipName.first().innerText()).trim() === "big-paste.gif";
      return okName && (await ap.locator(".composer-attachments .att-chip.upload").count()) === 0;
    }, "large pasted GIF uploaded into composer", 25000, 150);
    const beforeBigPaste = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await clickSend(ap);
    const confirmBanner = ap.locator(".composer-banner.gif-confirm[role='alert']");
    await confirmBanner.waitFor({ timeout: 5000 });
    const bannerText = (await confirmBanner.innerText()).replace(/\s+/g, " ");
    assert(bannerText.includes(dictValue("en", "gif.largePendingTitle")), `composer banner title, got: ${bannerText}`);
    assert(bannerText.includes(dictValue("en", "gif.largePendingBody")), `composer banner body, got: ${bannerText}`);
    const primary = confirmBanner.locator("button.btn-primary");
    const ghost = confirmBanner.locator("button.btn-ghost");
    assert((await primary.innerText()).includes(dictValue("en", "gif.confirmSend")), "banner confirm button");
    assertEqual((await ghost.innerText()).trim(), dictValue("en", "common.cancel"), "banner cancel button");
    await sleep(450);
    assertEqual(await currentMaxMessageId(base, owner.token, ctx.generalId), beforeBigPaste, "composer large GIF blocked pending confirm");
    assertEqual(await ap.locator(".composer-attachments .att-chip:not(.upload)").count(), 1, "attachment chip kept while confirming");

    // Cancel keeps the draft attachment and sends nothing.
    await ghost.click();
    await waitFor(async () => (await ap.locator(".composer-banner.gif-confirm").count()) === 0, "cancel closes gif confirm banner", 5000, 80);
    assertEqual(await currentMaxMessageId(base, owner.token, ctx.generalId), beforeBigPaste, "cancel sends nothing");
    assertEqual(await ap.locator(".composer-attachments .att-chip:not(.upload)").count(), 1, "attachment kept after cancel");

    // Send again + confirm.
    await clickSend(ap);
    await confirmBanner.waitFor({ timeout: 5000 });
    await confirmBanner.locator("button.btn-primary").click();
    const bigPasteMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeBigPaste, (m) =>
      (m.attachments ?? []).some((a) => a.filename === "big-paste.gif")
    );
    ctx.msgs.gifBigPaste = bigPasteMsg.id;
    assertEqual(bigPasteMsg.content, "", "confirmed large paste message content empty");
    assertEqual(bigPasteMsg.attachments[0].mime, "image/gif", "large paste mime");
    assertEqual(bigPasteMsg.attachments[0].size, bigGif.length, "large paste size");
    ctx.sizes.bigPaste = bigGif.length;
    await waitFor(async () => (await ap.locator(".composer-banner.gif-confirm").count()) === 0, "banner cleared after send", 5000, 80);
    await waitFor(async () => (await ap.locator(".composer-attachments .att-chip").count()) === 0, "attachments cleared after confirmed send", 5000, 100);

    // Bob receives the second large GIF gated as well.
    const bobPasteMsg = msgById(bp, bigPasteMsg.id);
    await bobPasteMsg.waitFor({ timeout: 12000 });
    const bobPasteGif = bobPasteMsg.locator(".msg-gif[data-gif-attachment]");
    await bobPasteGif.waitFor({ timeout: 8000 });
    assert((await bobPasteGif.getAttribute("class")).includes("is-gated"), "pasted large GIF gated on Bob");
    assertEqual((await bobPasteGif.locator(".msg-gif-name").innerText()).trim(), "big-paste.gif", "pasted large GIF filename on Bob");

    await ctx.shot(ap, "14-gif-large");
    return "large picker upload + paste ask for confirmation; large messages gated until click-to-play; cancel keeps draft";
  });
}
