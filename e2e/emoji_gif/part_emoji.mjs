// Steps 4-6: Unicode picker, custom emoji insertion/rendering, rename stability.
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
  openEmojiPicker,
  closePicker,
  pickerTab,
  clickSend,
  sendTextMessage,
  msgById,
  currentMaxMessageId,
  waitNewMessage,
  apiMessages,
  openAdminEmojis,
  adminRename,
} from "./helpers.mjs";

function waitEmojiImg(page, msgId, emojiId, shortcode = null) {
  const sel = shortcode
    ? `img.msg-emoji[data-emoji-id="${emojiId}"][data-emoji-shortcode="${shortcode}"]`
    : `img.msg-emoji[data-emoji-id="${emojiId}"]`;
  const img = msgById(page, msgId).locator(sel);
  return img.waitFor({ timeout: 10000 }).then(async () => {
    await page.waitForFunction(
      ({ msgId, emojiId }) => {
        const el = document.querySelector(
          `.msg[data-message-id="${msgId}"] img.msg-emoji[data-emoji-id="${emojiId}"]`
        );
        return Boolean(el && el.complete && el.naturalWidth > 0);
      },
      { msgId, emojiId },
      { timeout: 10000 }
    );
    return img;
  });
}

export async function runEmojiSteps(ctx, step) {
  const { owner, alice, bob, base } = ctx;
  const ap = alice.page;
  const bp = bob.page;
  const ta = ap.locator(SEL.composerInput);

  await step(4, "Unicode emoji picker: search, categories, skin tone, multi-codepoint, keyboard, recents", async () => {
    await openChannel(ap, "general");
    await setComposerText(ap, "");
    const picker = await openEmojiPicker(ap);

    // Fresh profile: recents empty, search autofocused.
    const emptyState = picker.locator(".emoji-empty[role=status]");
    await emptyState.waitFor({ timeout: 5000 });
    assertEqual((await emptyState.innerText()).trim(), dictValue("en", "emoji.recentsEmpty"), "recents empty text");
    await ap.waitForFunction(
      () => document.activeElement?.classList.contains("emoji-search-input"),
      null,
      { timeout: 5000 }
    );

    const search = picker.locator(".emoji-search-input");
    await search.fill("waving");
    const waveCell = picker.locator('button[data-emoji-cell][title="Waving hand"]');
    await waveCell.waitFor({ timeout: 5000 });
    assertEqual(await waveCell.getAttribute("data-emoji"), "👋", "default waving hand sequence");
    assertEqual(
      (await picker.locator(".emoji-section h4").first().innerText()).trim(),
      dictValue("en", "emoji.searchResults"),
      "search results heading"
    );

    // No results state + clear search.
    await search.fill("zzzzzz");
    await picker.locator(".emoji-empty[role=status]").waitFor({ timeout: 5000 });
    assertEqual(
      (await picker.locator(".emoji-empty[role=status]").innerText()).trim(),
      fillTemplate(dictValue("en", "emoji.noResults"), { query: "zzzzzz" }),
      "no results text"
    );
    await picker.locator(".emoji-search-clear").click();
    assertEqual(await search.inputValue(), "", "search cleared");
    await picker.locator(".emoji-empty[role=status]").waitFor({ timeout: 5000 });

    // Categories.
    await picker.locator('[data-category="flags"]').click();
    await picker.locator('[data-emoji-section="flags"]').waitFor({ timeout: 5000 });
    const iran = picker.locator('button[data-emoji-cell][title="Flag of Iran"]');
    await iran.waitFor({ timeout: 5000 });
    assertEqual(await iran.getAttribute("data-emoji"), "🇮🇷", "flag emoji preserved");
    await picker.locator('[data-category="smileys"]').click();
    await picker.locator('[data-emoji-section="smileys"]').waitFor({ timeout: 5000 });
    await picker.locator('button[data-emoji-cell][title="Partying face"]').waitFor({ timeout: 5000 });

    // Multi-codepoint search values.
    await search.fill("family");
    const famCell = picker.locator('button[data-emoji-cell][title="Family"]');
    await famCell.waitFor({ timeout: 5000 });
    assertEqual(await famCell.getAttribute("data-emoji"), "👨‍👩‍👧‍👦", "ZWJ family sequence intact");
    await search.fill("rainbow");
    const rainbowCell = picker.locator('button[data-emoji-cell][title="Rainbow flag"]');
    await rainbowCell.waitFor({ timeout: 5000 });
    assertEqual(await rainbowCell.getAttribute("data-emoji"), "🏳️‍🌈", "rainbow flag sequence intact");
    await search.fill("technologist");
    await picker.locator('button[data-emoji-cell][title="Woman technologist"]').waitFor({ timeout: 5000 });
    await closePicker(ap);

    // Caret insertion of a multi-codepoint emoji between A and B.
    await setComposerText(ap, "AB");
    await ta.evaluate((el) => {
      el.focus();
      el.setSelectionRange(1, 1);
    });
    await openEmojiPicker(ap);
    const search2 = ap.locator(`${SEL.picker} .emoji-search-input`);
    await search2.fill("family");
    await ap.locator(`${SEL.picker} button[data-emoji-cell][title="Family"]`).click();
    await waitFor(async () => (await ta.inputValue()) === "A👨‍👩‍👧‍👦B", "family inserted at caret", 5000, 80);
    const caret = await ta.evaluate((el) => el.selectionStart);
    assertEqual(caret, 1 + "👨‍👩‍👧‍👦".length, "caret placed after inserted ZWJ sequence");
    assertEqual(await ap.locator(SEL.picker).count(), 1, "picker remains open after inserting emoji");

    // Skin tone applies only to tone-capable emoji.
    await search2.fill("waving");
    const toneWave = ap.locator(`${SEL.picker} button[data-emoji-cell][title="Waving hand"]`);
    await toneWave.waitFor({ timeout: 5000 });
    await ap.locator(`${SEL.picker} [data-skin-tone="1"]`).click();
    await waitFor(
      async () =>
        (await ap
          .locator(`${SEL.picker} button[data-emoji-cell][title="Waving hand"]`)
          .getAttribute("data-emoji")) === "👋🏻",
      "skin tone modifier applied to waving hand",
      3000,
      80
    );
    await ap.locator(`${SEL.picker} button[data-emoji-cell][title="Waving hand"]`).click();
    await waitFor(async () => (await ta.inputValue()).includes("👋🏻"), "toned emoji inserted", 5000, 80);
    assertEqual(await ta.inputValue(), "A👨‍👩‍👧‍👦👋🏻B", "toned emoji inserted at caret");
    // Escape closes the picker.
    await ap.locator(`${SEL.picker} .emoji-search-input`).press("Escape");
    await ap.waitForFunction(() => !document.querySelector(".emoji-center-pop"), null, { timeout: 5000 });
    assertEqual(await ta.inputValue(), "A👨‍👩‍👧‍👦👋🏻B", "draft preserved after closing picker");
    await setComposerText(ap, "");

    // Keyboard navigation: ArrowDown/Enter focuses first cell, ArrowRight moves.
    await openEmojiPicker(ap);
    const search3 = ap.locator(`${SEL.picker} .emoji-search-input`);
    await search3.fill("face");
    await ap.locator(`${SEL.picker} button[data-emoji-cell]`).first().waitFor({ timeout: 5000 });
    await search3.press("ArrowDown");
    await ap.waitForFunction(() => document.activeElement?.matches("button[data-emoji-cell]"), null, {
      timeout: 5000,
    });
    const firstCell = await ap.evaluate(() => ({
      title: document.activeElement.title,
      emoji: document.activeElement.getAttribute("data-emoji"),
    }));
    await ap.keyboard.press("ArrowRight");
    const secondCell = await ap.evaluate(() => ({
      title: document.activeElement.title,
      emoji: document.activeElement.getAttribute("data-emoji"),
    }));
    assert(
      firstCell.title !== secondCell.title || firstCell.emoji !== secondCell.emoji,
      "ArrowRight moves focus to the next emoji cell"
    );
    await search3.focus();
    await search3.press("Enter");
    await ap.waitForFunction(() => document.activeElement?.matches("button[data-emoji-cell]"), null, {
      timeout: 5000,
    });
    await ap.keyboard.press("Escape");
    await ap.waitForFunction(() => !document.querySelector(".emoji-center-pop"), null, { timeout: 5000 });

    // Recents + frequent (>= 2 uses).
    await setComposerText(ap, "");
    await openEmojiPicker(ap);
    const search4 = ap.locator(`${SEL.picker} .emoji-search-input`);
    await search4.fill("sparkles");
    const sparkles = ap.locator(`${SEL.picker} button[data-emoji-cell][title="Sparkles"]`);
    await sparkles.waitFor({ timeout: 5000 });
    await sparkles.click();
    await sparkles.click();
    await waitFor(async () => (await ta.inputValue()) === "✨✨", "two sparkles inserted", 5000, 80);
    await closePicker(ap);
    await setComposerText(ap, "");

    await openEmojiPicker(ap);
    const picker2 = ap.locator(SEL.picker);
    await picker2.locator('[data-emoji-section="recent"]').waitFor({ timeout: 5000 });
    const recentVals = await picker2
      .locator('[data-emoji-section="recent"] button[data-emoji-cell]')
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-emoji")));
    assert(recentVals.includes("✨"), "Sparkles present in recents");
    assert(recentVals.includes("👋🏻"), "toned waving hand present in recents");
    assert(recentVals.includes("👨‍👩‍👧‍👦"), "Family present in recents");
    await picker2.locator('[data-emoji-section="frequent"]').waitFor({ timeout: 5000 });
    const frequentVals = await picker2
      .locator('[data-emoji-section="frequent"] button[data-emoji-cell]')
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-emoji")));
    assertEqual(frequentVals.join(""), "✨", "only emoji used at least twice appears in frequent");
    const prefsRaw = await ap.evaluate(() => localStorage.getItem("siow.emojiCenter.prefs.v1"));
    assert(prefsRaw && JSON.parse(prefsRaw).unicodeFreq["✨"] === 2, "prefs persisted in localStorage");

    // Outside mousedown closes the picker.
    await ap.locator(".chat-head h2").click();
    await ap.waitForFunction(() => !document.querySelector(".emoji-center-pop"), null, { timeout: 5000 });
    return "search/categories/skin tone/ZWJ/caret/keyboard/recents+frequent verified";
  });

  await step(5, "Custom emoji picker insert, typed :shortcode: conversion, rendering on second client", async () => {
    await openChannel(bp, "general");
    await openChannel(ap, "general");
    await setComposerText(ap, "");
    await openEmojiPicker(ap);
    await pickerTab(ap, "server");
    assertEqual(
      await ap.locator(`${SEL.picker} .emoji-search-input`).getAttribute("placeholder"),
      dictValue("en", "emoji.searchServerPlaceholder"),
      "server search placeholder"
    );
    await ap.locator('[data-emoji-section="server-all"]').waitFor({ timeout: 5000 });
    assertEqual(
      await ap.locator('[data-emoji-section="server-all"] button[data-emoji-id]').count(),
      2,
      "two server emojis in picker"
    );
    const heartCell = ap.locator('[data-emoji-section="server-all"] button[data-emoji-id][data-emoji-shortcode="siow_heart"]');
    await heartCell.waitFor({ timeout: 5000 });
    assertEqual(await heartCell.getAttribute("title"), "Siow Heart — :siow_heart:", "custom cell title");
    assertEqual(
      await heartCell.getAttribute("aria-label"),
      fillTemplate(dictValue("en", "emoji.serverInsertLabel"), { shortcode: "siow_heart" }),
      "custom cell aria label"
    );
    // Search filters the server list.
    await ap.locator(`${SEL.picker} .emoji-search-input`).fill("party");
    await waitFor(
      async () => (await ap.locator('[data-emoji-section="server-all"] button[data-emoji-id]').count()) === 1,
      "server search filters to one emoji",
      5000,
      80
    );
    assertEqual(
      await ap.locator('[data-emoji-section="server-all"] button[data-emoji-id]').getAttribute("data-emoji-shortcode"),
      "siow_party",
      "server search result"
    );
    await ap.locator(`${SEL.picker} .emoji-search-clear`).click();

    // Pick inserts :shortcode: into the composer.
    await ap.locator('[data-emoji-section="server-all"] button[data-emoji-shortcode="siow_party"]').click();
    await waitFor(async () => (await ta.inputValue()) === ":siow_party:", "picker inserts shortcode text", 5000, 80);
    await closePicker(ap);
    await sleep(80);
    await ta.press("End");
    await ta.pressSequentially(" time");
    assertEqual(await ta.inputValue(), ":siow_party: time", "typed text appended after shortcode");

    const beforeParty = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await clickSend(ap);
    const partyMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeParty, (m) =>
      m.content.includes("time")
    );
    ctx.msgs.party = partyMsg.id;
    assertEqual(partyMsg.content, `<ce:${ctx.ids.party}> time`, "shortcode normalized to stable id token");
    assert(!partyMsg.content.includes(":siow_party:"), "shortcode not stored verbatim");
    await waitEmojiImg(ap, partyMsg.id, ctx.ids.party, "siow_party");
    await waitEmojiImg(bp, partyMsg.id, ctx.ids.party, "siow_party");
    const alt = await msgById(bp, partyMsg.id)
      .locator(`img.msg-emoji[data-emoji-id="${ctx.ids.party}"]`)
      .getAttribute("alt");
    assertEqual(alt, ":siow_party:", "custom emoji alt text uses shortcode");

    // Typed :shortcode: is converted on send.
    const beforeTyped = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await sendTextMessage(ap, ":siow_heart: typed");
    const heartMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeTyped, (m) =>
      m.content.includes("typed")
    );
    ctx.msgs.heart = heartMsg.id;
    assertEqual(heartMsg.content, `<ce:${ctx.ids.heart}> typed`, "typed shortcode normalized");
    await waitEmojiImg(ap, heartMsg.id, ctx.ids.heart, "siow_heart");
    await waitEmojiImg(bp, heartMsg.id, ctx.ids.heart, "siow_heart");

    // Unknown shortcodes remain literal text.
    const beforeLiteral = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await sendTextMessage(ap, ":notreal: stays literal");
    const literalMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeLiteral, (m) =>
      m.content.includes("notreal")
    );
    ctx.msgs.literal = literalMsg.id;
    assertEqual(literalMsg.content, ":notreal: stays literal", "unknown shortcode kept literal");
    await msgById(bp, literalMsg.id).waitFor({ timeout: 10000 });
    assertEqual(
      await msgById(bp, literalMsg.id).locator("img.msg-emoji").count(),
      0,
      "unknown shortcode renders no custom emoji image"
    );
    assert((await msgById(bp, literalMsg.id).innerText()).includes(":notreal: stays literal"), "literal text shown");

    // Used custom emoji shows in the server tab's recent section.
    await openEmojiPicker(ap);
    await pickerTab(ap, "server");
    await ap.locator('[data-emoji-section="server-recent"]').waitFor({ timeout: 5000 });
    assertEqual(
      await ap
        .locator('[data-emoji-section="server-recent"] button[data-emoji-id]')
        .first()
        .getAttribute("data-emoji-shortcode"),
      "siow_party",
      "recently used custom emoji appears in server recent"
    );
    await closePicker(ap);
    return "picker insert + typed conversion stored stable <ce:id>, rendered on Alice and Bob";
  });

  await step(6, "Renaming a custom emoji updates historical messages live", async () => {
    const heartId = ctx.ids.heart;
    await openAdminEmojis(owner.page, "en");
    await adminRename(owner.page, heartId, { name: "Siow Love", shortcode: "siow_love" });
    ctx.ids.love = heartId;

    const row = owner.page.locator(`[data-emoji-admin-row="${heartId}"]`);
    const text = (await row.innerText()).replace(/\s+/g, " ");
    assert(text.includes("Siow Love") && text.includes(":siow_love:"), "admin row shows renamed values");

    // Existing messages keep their stable token but render with the new shortcode live.
    await waitEmojiImg(ap, ctx.msgs.heart, heartId, "siow_love");
    await waitEmojiImg(bp, ctx.msgs.heart, heartId, "siow_love");
    const bobAlt = await msgById(bp, ctx.msgs.heart)
      .locator(`img.msg-emoji[data-emoji-id="${heartId}"]`)
      .getAttribute("alt");
    assertEqual(bobAlt, ":siow_love:", "renamed shortcode reflected in alt text");

    const apiList = await apiMessages(base, owner.token, ctx.generalId, 100);
    const stored = apiList.find((m) => m.id === ctx.msgs.heart);
    assertEqual(stored.content, `<ce:${heartId}> typed`, "stored message keeps stable id after rename");

    await openEmojiPicker(ap);
    await pickerTab(ap, "server");
    await ap.locator('button[data-emoji-shortcode="siow_love"]').waitFor({ timeout: 5000 });
    assertEqual(await ap.locator('button[data-emoji-shortcode="siow_heart"]').count(), 0, "old shortcode gone from picker");
    await closePicker(ap);
    return "same emoji id, existing message rendered as :siow_love: without reload";
  });
}
