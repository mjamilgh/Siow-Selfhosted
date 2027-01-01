// Steps 7-9: custom/Unicode reactions, disable/enable behavior, replies, edits,
// and deleted-emoji historical rendering.
import {
  dictValue,
  fillTemplate,
  assert,
  assertEqual,
  waitFor,
  sleep,
  openChannel,
  setComposerText,
  clickSend,
  sendTextMessage,
  msgById,
  hoverMessage,
  openReactionMenu,
  reactionItem,
  currentMaxMessageId,
  waitNewMessage,
  apiMessages,
  apiUploadEmoji,
  apiDeleteEmoji,
  openEmojiPicker,
  pickerTab,
  closePicker,
  openAdminEmojis,
  closeModal,
  adminToggle,
  adminRowById,
  apiJson,
  SEL,
} from "./helpers.mjs";
import { makePng } from "./fixtures.mjs";

async function waitReactionCount(page, msgId, key, count, timeout = 10000) {
  await waitFor(
    async () => {
      const item = reactionItem(page, msgId, key);
      if ((await item.count()) === 0) return false;
      const txt = (await item.locator(".reaction-count").innerText()).trim();
      return txt === String(count);
    },
    `reaction ${key} count ${count} on message ${msgId}`,
    timeout,
    100
  );
}

async function waitCustomEmojiImg(page, msgId, emojiId, timeout = 10000) {
  await page.waitForFunction(
    ({ msgId, emojiId }) => {
      const el = document.querySelector(`.msg[data-message-id="${msgId}"] img.msg-emoji[data-emoji-id="${emojiId}"]`);
      return Boolean(el && el.complete && el.naturalWidth > 0);
    },
    { msgId, emojiId },
    { timeout }
  );
}

async function waitReactionImg(page, msgId, key, timeout = 10000) {
  await page.waitForFunction(
    ({ msgId, key }) => {
      const el = document.querySelector(
        `.msg[data-message-id="${msgId}"] .reaction-item[data-reaction-key="${key}"] img.reaction-custom-img`
      );
      return Boolean(el && el.complete && el.naturalWidth > 0);
    },
    { msgId, key },
    { timeout }
  );
}

async function clickMessageAction(page, msgId, labelKey) {
  const msg = await hoverMessage(page, msgId);
  const label = dictValue("en", labelKey);
  const btn = msg.locator(`.msg-actions button[aria-label="${label}"]`);
  await btn.waitFor({ state: "visible", timeout: 5000 });
  await btn.click();
  return msg;
}

export async function runReactionsSteps(ctx, step) {
  const { owner, alice, bob, base } = ctx;
  const ap = alice.page;
  const bp = bob.page;
  const op = owner.page;
  const partyId = ctx.ids.party;
  const heartId = ctx.ids.heart;
  const partyKey = `ce:${partyId}`;
  const heartKey = `ce:${heartId}`;

  await step(7, "Reactions with custom emoji (stable ce:<id> keys) and Unicode, counts, duplicate prevention, user list", async () => {
    await openChannel(ap, "general");
    await openChannel(bp, "general");
    const msgId = ctx.msgs.party;
    await msgById(ap, msgId).waitFor({ timeout: 10000 });
    await msgById(bp, msgId).waitFor({ timeout: 10000 });

    // Reaction menu lists quick Unicode reactions plus enabled custom emojis.
    const { menu } = await openReactionMenu(ap, msgId);
    assertEqual(await menu.locator(".emoji-pick[aria-label='🔥']").count(), 1, "quick Unicode reaction present");
    await menu.locator(`.emoji-pick-custom[data-emoji-id="${partyId}"]`).waitFor({ timeout: 5000 });
    const partyPick = menu.locator(`.emoji-pick-custom[data-emoji-id="${partyId}"]`);
    assertEqual(await partyPick.getAttribute("data-emoji-shortcode"), "siow_party", "custom pick shortcode");
    assertEqual(
      await partyPick.getAttribute("title"),
      `:siow_party: — ${"Siow Party"}`,
      "custom pick title"
    );
    assertEqual(
      await partyPick.getAttribute("aria-label"),
      fillTemplate(dictValue("en", "emoji.reactWith"), { shortcode: "siow_party" }),
      "custom pick aria label"
    );
    await menu.locator(`.emoji-pick-custom[data-emoji-id="${heartId}"][data-emoji-shortcode="siow_love"]`).waitFor({
      timeout: 5000,
    });

    // Alice reacts with the custom emoji.
    await partyPick.click();
    await waitFor(async () => (await menu.count()) === 0, "reaction menu closes after pick", 5000, 80);
    await waitReactionCount(ap, msgId, partyKey, 1);
    const chipA = reactionItem(ap, msgId, partyKey).locator(".reaction-chip");
    assertEqual(await chipA.getAttribute("aria-pressed"), "true", "Alice chip pressed after reacting");
    await waitReactionImg(ap, msgId, partyKey);
    // Stable key `ce:<id>` is used, never the shortcode.
    assertEqual(
      await msgById(ap, msgId).locator('.reaction-item[data-reaction-key^="ce:"]').count(),
      1,
      "one custom reaction keyed by ce:<id>"
    );
    assertEqual(await msgById(ap, msgId).locator("[data-reaction-key=':siow_party:']").count(), 0, "no shortcode key");

    // Alice reacts with a quick Unicode emoji on the same message.
    await (await openReactionMenu(ap, msgId)).menu.locator(".emoji-pick[aria-label='🔥']").click();
    await waitReactionCount(ap, msgId, "🔥", 1);
    assertEqual(
      await reactionItem(ap, msgId, "🔥").locator(".reaction-emoji").innerText(),
      "🔥",
      "Unicode reaction glyph rendered"
    );

    // Bob adds the same custom reaction -> count becomes 2 on both clients via WS.
    const bobMenu = (await openReactionMenu(bp, msgId)).menu;
    await bobMenu.locator(`.emoji-pick-custom[data-emoji-id="${partyId}"]`).click();
    await waitReactionCount(bp, msgId, partyKey, 2);
    await waitReactionCount(ap, msgId, partyKey, 2);
    assertEqual(
      await reactionItem(bp, msgId, partyKey).locator(".reaction-chip").getAttribute("aria-pressed"),
      "true",
      "Bob chip pressed"
    );
    assertEqual(
      await reactionItem(ap, msgId, partyKey).locator(".reaction-chip").getAttribute("aria-pressed"),
      "true",
      "Alice chip still pressed when Bob joins"
    );

    // Reaction users popover lists both members with a "you" marker for self.
    await reactionItem(ap, msgId, partyKey).locator(".reaction-users-btn").click();
    const pop = reactionItem(ap, msgId, partyKey).locator(".reaction-users-pop");
    await pop.waitFor({ timeout: 5000 });
    const usersText = (await pop.locator(".reaction-users-list").innerText()).replace(/\s+/g, " ");
    assert(usersText.includes("Alice") && usersText.includes("Bob"), "popover lists both reacting users");
    assertEqual(await pop.locator(".reaction-users-you").count(), 1, "one 'you' marker for self");
    assertEqual(
      (await pop.locator(".reaction-users-you").innerText()).trim(),
      dictValue("en", "common.you"),
      "you marker text"
    );
    await reactionItem(ap, msgId, partyKey).locator(".reaction-users-btn").click();
    await waitFor(async () => (await pop.count()) === 0, "reaction users popover closes on toggle", 5000, 80);

    // Duplicate prevention: Alice clicking her own chip removes her reaction (count 1), never count 2 for one user.
    await reactionItem(ap, msgId, partyKey).locator(".reaction-chip").click();
    await waitReactionCount(ap, msgId, partyKey, 1);
    await waitReactionCount(bp, msgId, partyKey, 1);
    assertEqual(
      await reactionItem(ap, msgId, partyKey).locator(".reaction-chip").getAttribute("aria-pressed"),
      "false",
      "Alice chip unpressed after toggling off"
    );
    await waitReactionImg(ap, msgId, partyKey);
    // Re-add so the reaction has two users again for later persistence checks.
    await (await openReactionMenu(ap, msgId)).menu.locator(`.emoji-pick-custom[data-emoji-id="${partyId}"]`).click();
    await waitReactionCount(ap, msgId, partyKey, 2);
    await waitReactionCount(bp, msgId, partyKey, 2);
    assertEqual(await reactionItem(ap, msgId, partyKey).locator(".reaction-chip").getAttribute("aria-pressed"), "true");

    // Usage counters in the admin panel reflect message + reaction uses (reopen admin to refresh).
    await closeModal(op);
    await openAdminEmojis(op, "en");
    const partyRowText = (await adminRowById(op, partyId).innerText()).replace(/\s+/g, " ");
    assert(
      partyRowText.includes("2 reaction use(s)"),
      `party row shows 2 reaction uses, got: ${partyRowText}`
    );
    assert(
      /[1-9]\d* message use\(s\)/.test(partyRowText),
      `party row shows message uses, got: ${partyRowText}`
    );
    const heartRowText = (await adminRowById(op, heartId).innerText()).replace(/\s+/g, " ");
    assert(
      /[1-9]\d* message use\(s\)/.test(heartRowText),
      `heart row shows message uses, got: ${heartRowText}`
    );
    await ctx.shot(ap, "07-reactions");

    // Server rejects shortcode reaction keys (only stable ce:<id>).
    const rawShortcode = await apiJson(base, `/api/messages/${msgId}/reactions`, {
      method: "POST",
      token: alice.token,
      body: { emoji: ":siow_party:" },
    });
    assertEqual(rawShortcode.status, 400, "shortcode reaction key rejected by server");
    const rawCustom = await apiJson(base, `/api/messages/${msgId}/reactions`, {
      method: "POST",
      token: alice.token,
      body: { emoji: "ce:not-a-real-emoji" },
    });
    // Unknown custom id format is valid syntactically; the server must reject unknown ids or store an unresolved key.
    // Either way it must never corrupt existing reactions.
    await apiJson(base, `/api/messages/${msgId}/reactions/${encodeURIComponent("ce:not-a-real-emoji")}`, {
      method: "DELETE",
      token: alice.token,
    });
    assert([200, 400, 404].includes(rawCustom.status), `unknown custom reaction handled (${rawCustom.status})`);
    await waitReactionCount(ap, msgId, partyKey, 2);
    return "custom + Unicode reactions synced across clients; counts, toggle-off, popover and admin usage verified";
  });

  await step(8, "Disabling an emoji hides it from pickers/menus but preserves historical messages and reactions", async () => {
    const msgId = ctx.msgs.party;
    await openAdminEmojis(op, "en");
    await adminToggle(op, partyId, false);
    const disabledRow = (await adminRowById(op, partyId).innerText()).replace(/\s+/g, " ");
    assert(disabledRow.includes(dictValue("en", "admin.emoji.badgeDisabled")), "admin row shows disabled badge");

    // Historical message still renders the emoji image on both clients (served for history).
    await waitCustomEmojiImg(ap, msgId, partyId);
    await waitCustomEmojiImg(bp, msgId, partyId);
    // Existing reaction chip still resolves the image.
    await waitReactionImg(ap, msgId, partyKey);
    await waitReactionImg(bp, msgId, partyKey);
    await waitReactionCount(ap, msgId, partyKey, 2);

    // Reaction menu no longer offers the disabled emoji (live WS update, no reload).
    const { menu } = await openReactionMenu(ap, msgId);
    await waitFor(
      async () => (await menu.locator(`.emoji-pick-custom[data-emoji-id="${partyId}"]`).count()) === 0,
      "disabled emoji removed from reaction menu",
      8000,
      100
    );
    assertEqual(
      await menu.locator(`.emoji-pick-custom[data-emoji-id="${heartId}"]`).count(),
      1,
      "enabled emoji still in reaction menu"
    );
    await menu.locator(`.emoji-pick-custom[data-emoji-id="${heartId}"]`).click();
    await waitReactionCount(ap, msgId, heartKey, 1);
    // Remove the heart reaction again so later counts stay predictable.
    await reactionItem(ap, msgId, heartKey).locator(".reaction-chip").click();
    await waitFor(async () => (await reactionItem(ap, msgId, heartKey).count()) === 0, "heart reaction removed", 5000, 100);

    // Server tab of the member picker hides the disabled emoji.
    await openEmojiPicker(ap);
    await pickerTab(ap, "server");
    await ap.locator(`[data-emoji-section="server-all"] [data-emoji-id="${heartId}"]`).waitFor({ timeout: 5000 });
    await waitFor(
      async () => (await ap.locator(`[data-emoji-section="server-all"] [data-emoji-id="${partyId}"]`).count()) === 0,
      "disabled emoji removed from server picker",
      8000,
      100
    );
    assertEqual(
      await ap.locator('[data-emoji-section="server-all"] [data-emoji-id]').count(),
      1,
      "only enabled emoji listed in server picker"
    );
    await closePicker(ap);

    // Typed disabled shortcode stays literal text when sent.
    const before = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await sendTextMessage(ap, ":siow_party: after disable");
    const literal = await waitNewMessage(base, owner.token, ctx.generalId, before, (m) =>
      m.content.includes("after disable")
    );
    ctx.msgs.partyDisabled = literal.id;
    assertEqual(literal.content, ":siow_party: after disable", "disabled shortcode not normalized");
    await msgById(bp, literal.id).waitFor({ timeout: 10000 });
    assertEqual(
      await msgById(bp, literal.id).locator("img.msg-emoji").count(),
      0,
      "no custom emoji image rendered for disabled shortcode"
    );
    assert(
      (await msgById(bp, literal.id).innerText()).includes(":siow_party: after disable"),
      "literal disabled shortcode visible"
    );

    // API library for members hides the disabled emoji; the manager still sees it.
    const memberList = await apiJson(base, "/api/emojis", { token: alice.token });
    assertEqual(memberList.status, 200);
    assert(!memberList.json.emojis.some((e) => e.id === partyId), "member library excludes disabled emoji");
    const ownerList = await apiJson(base, "/api/emojis", { token: owner.token });
    const party = ownerList.json.emojis.find((e) => e.id === partyId);
    assertEqual(party.enabled, false, "manager library still lists disabled emoji");

    // Re-enable -> picker + reaction menu offer it again.
    await adminToggle(op, partyId, true);
    await openEmojiPicker(ap);
    await pickerTab(ap, "server");
    await ap.locator(`[data-emoji-section="server-all"] [data-emoji-id="${partyId}"]`).waitFor({ timeout: 8000 });
    await closePicker(ap);
    const menuAfter = (await openReactionMenu(ap, msgId)).menu;
    await menuAfter.locator(`.emoji-pick-custom[data-emoji-id="${partyId}"]`).waitFor({ timeout: 8000 });
    await menuAfter.locator(`.emoji-pick-custom[data-emoji-id="${partyId}"]`).click();
    await waitFor(async () => (await menuAfter.count()) === 0, "menu closed", 5000, 80);
    // Alice already had a party reaction, so the menu click toggled hers off and Bob remains
    // as the single reactor; re-add via the menu to restore two reactors.
    await waitReactionCount(ap, msgId, partyKey, 1);
    assertEqual(
      await reactionItem(ap, msgId, partyKey).locator(".reaction-chip").getAttribute("aria-pressed"),
      "false",
      "Alice reaction toggled off via re-enabled emoji menu"
    );
    await (await openReactionMenu(ap, msgId)).menu.locator(`.emoji-pick-custom[data-emoji-id="${partyId}"]`).click();
    await waitReactionCount(ap, msgId, partyKey, 2);
    assertEqual(await msgById(ap, msgId).locator(`img.msg-emoji[data-emoji-id="${partyId}"]`).count(), 1);
    return "disabled emoji hidden from pickers/menus and typed text stays literal; history + reactions keep rendering; re-enable restores";
  });

  await step(9, "Replies and edits with custom emojis, plus deleted-emoji fallback rendering", async () => {
    const msgId = ctx.msgs.party;

    // --- Reply with a custom emoji from Bob to Alice's message -------------
    const replyMsgTarget = await hoverMessage(bp, msgId);
    const replyBtn = replyMsgTarget.locator(`.msg-actions button[aria-label="${dictValue("en", "chat.reply")}"]`);
    await replyBtn.waitFor({ state: "visible", timeout: 5000 });
    await replyBtn.click();
    const replyBanner = bp.locator(".composer-banner.reply");
    await replyBanner.waitFor({ timeout: 5000 });
    const replyBannerText = (await replyBanner.innerText()).replace(/\s+/g, " ");
    assert(
      replyBannerText.includes(fillTemplate(dictValue("en", "chat.replyingTo"), { name: "Alice" })),
      `reply banner names the author, got: ${replyBannerText}`
    );
    await replyBanner.locator(`img.msg-emoji[data-emoji-id="${partyId}"]`).waitFor({ timeout: 5000 });

    const beforeReply = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await setComposerText(bp, ":siow_love: reply");
    await clickSend(bp);
    const replyMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeReply, (m) =>
      m.content.includes("reply")
    );
    ctx.msgs.reply = replyMsg.id;
    assertEqual(replyMsg.content, `<ce:${heartId}> reply`, "reply shortcode normalized to stable id");
    assertEqual(replyMsg.reply_to_id, msgId, "reply_to_id points to target message");
    assert(replyMsg.reply_preview, "reply_preview hydrated");
    assertEqual(replyMsg.reply_preview.user.display_name, "Alice", "reply preview author");
    assert(
      replyMsg.reply_preview.content.includes(`<ce:${partyId}>`),
      "reply preview content keeps stable emoji token"
    );
    await waitFor(async () => (await bp.locator(".composer-banner.reply").count()) === 0, "reply banner cleared", 5000, 80);

    // Alice sees Bob's reply with a rendered custom emoji in the preview and body.
    const aliceReply = msgById(ap, replyMsg.id);
    await aliceReply.waitFor({ timeout: 10000 });
    const preview = aliceReply.locator(".msg-reply-preview");
    await preview.waitFor({ timeout: 5000 });
    assertEqual((await preview.locator(".msg-reply-author").innerText()).trim(), "Alice", "reply preview author on Alice");
    await preview.locator(`img.msg-emoji[data-emoji-id="${partyId}"][data-emoji-shortcode="siow_party"]`).waitFor({ timeout: 8000 });
    await waitCustomEmojiImg(ap, replyMsg.id, heartId);

    // --- Edit: prefill converts stable token back to :shortcode: ----------
    await clickMessageAction(ap, msgId, "chat.edit");
    const editBanner = ap.locator(".composer-banner.edit");
    await editBanner.waitFor({ timeout: 5000 });
    assert(
      (await editBanner.innerText()).includes(dictValue("en", "chat.edit")),
      "edit banner shows edit title"
    );
    await editBanner.locator(`img.msg-emoji[data-emoji-id="${partyId}"]`).waitFor({ timeout: 5000 });
    const ta = ap.locator(SEL.composerInput);
    await waitFor(async () => (await ta.inputValue()) === ":siow_party: time", "edit prefill uses :shortcode:", 5000, 80);
    assertEqual(await ta.inputValue(), ":siow_party: time", "editable shortcode text");

    // Cancel path leaves the message untouched.
    await ta.fill(":siow_party: should not save");
    await ap.locator(".composer-edit-actions button.btn-ghost").click();
    await waitFor(async () => (await ap.locator(".composer-banner.edit").count()) === 0, "edit cancelled", 5000, 80);
    await sleep(150);
    let stored = (await apiMessages(base, owner.token, ctx.generalId, 100)).find((m) => m.id === msgId);
    assertEqual(stored.content, `<ce:${partyId}> time`, "cancelled edit leaves stored content unchanged");

    // Real edit: swap the emoji shortcode and text.
    await clickMessageAction(ap, msgId, "chat.edit");
    await ap.locator(".composer-banner.edit").waitFor({ timeout: 5000 });
    await waitFor(async () => (await ta.inputValue()) === ":siow_party: time", "edit prefill again", 5000, 80);
    await ta.fill(":siow_love: edited party");
    await ap.locator(".composer-edit-actions button.btn-primary").click();
    await waitFor(async () => (await ap.locator(".composer-banner.edit").count()) === 0, "edit saved", 5000, 80);
    await waitFor(
      async () => {
        const list = await apiMessages(base, owner.token, ctx.generalId, 100);
        const m = list.find((x) => x.id === msgId);
        return m && m.content === `<ce:${heartId}> edited party`;
      },
      "edited message persisted with stable emoji token",
      8000,
      150
    );
    stored = (await apiMessages(base, owner.token, ctx.generalId, 100)).find((m) => m.id === msgId);
    assert(stored.edited_at, "edited_at set");
    assertEqual(stored.content, `<ce:${heartId}> edited party`, "edited content");
    await waitFor(
      async () => (await msgById(bp, msgId).locator(`img.msg-emoji[data-emoji-id="${heartId}"]`).count()) === 1,
      "Bob sees edited message rendered with renamed heart emoji",
      8000,
      100
    );
    assertEqual(
      await msgById(bp, msgId).locator(`img.msg-emoji[data-emoji-id="${partyId}"]`).count(),
      0,
      "party emoji gone from edited message"
    );
    assert((await msgById(bp, msgId).innerText()).includes("edited party"), "edited text shown on Bob");
    // The existing custom reaction on the same message survived editing.
    await waitReactionCount(bp, msgId, partyKey, 2);

    // --- Deleted emoji fallback --------------------------------------------
    const gonePng = makePng({ width: 40, height: 40, rgb: [130, 60, 200] });
    const upload = await apiUploadEmoji(base, owner.token, {
      name: "Siow Gone",
      shortcode: "siow_gone",
      buffer: gonePng,
      filename: "gone.png",
      mimeType: "image/png",
    });
    assert(upload.status === 200 || upload.status === 201, `temp emoji upload failed: ${upload.status} ${upload.text}`);
    const goneId = upload.json.id;
    assertEqual(upload.json.shortcode, "siow_gone", "temp emoji shortcode");
    await waitFor(
      async () =>
        (await ap.locator(`.emoji-pick-custom[data-emoji-id="${goneId}"]`).count()) >= 0 &&
        (await apiJson(base, "/api/emojis", { token: alice.token })).json.emojis.some((e) => e.id === goneId),
      "temp emoji synced to member library",
      8000,
      150
    );

    const beforeGone = await currentMaxMessageId(base, owner.token, ctx.generalId);
    await sendTextMessage(ap, ":siow_gone: will be deleted");
    const goneMsg = await waitNewMessage(base, owner.token, ctx.generalId, beforeGone, (m) =>
      m.content.includes("will be deleted")
    );
    ctx.msgs.gone = goneMsg.id;
    assertEqual(goneMsg.content, `<ce:${goneId}> will be deleted`, "temp shortcode normalized");
    await waitCustomEmojiImg(bp, goneMsg.id, goneId);

    // Bob reacts with the temp emoji so a reaction on a soon-deleted emoji exists.
    const goneMenu = (await openReactionMenu(bp, goneMsg.id)).menu;
    await goneMenu.locator(`.emoji-pick-custom[data-emoji-id="${goneId}"]`).click();
    await waitReactionCount(bp, goneMsg.id, `ce:${goneId}`, 1);
    await waitReactionCount(ap, goneMsg.id, `ce:${goneId}`, 1);
    await waitReactionImg(ap, goneMsg.id, `ce:${goneId}`);

    // Delete the emoji from the library.
    const del = await apiDeleteEmoji(base, owner.token, goneId);
    assertEqual(del.status, 200, `delete temp emoji: ${del.text}`);

    // Historical message shows the localized unavailable fallback on both clients, no broken image.
    for (const [label, page] of [["Alice", ap], ["Bob", bp]]) {
      const missing = msgById(page, goneMsg.id).locator(`.emoji-missing[data-emoji-id="${goneId}"]`);
      await missing.waitFor({ timeout: 8000 });
      assertEqual((await missing.innerText()).trim(), dictValue("en", "emoji.unavailable"), `${label} missing emoji text`);
      assertEqual(
        await missing.getAttribute("title"),
        dictValue("en", "emoji.unavailableTitle"),
        `${label} missing emoji tooltip`
      );
      await waitFor(
        async () => (await msgById(page, goneMsg.id).locator("img.msg-emoji").count()) === 0,
        `${label} no broken emoji img for deleted emoji`,
        8000,
        100
      );
      assert((await msgById(page, goneMsg.id).innerText()).includes("will be deleted"), `${label} keeps surrounding text`);
      // Existing reaction chips fall back gracefully.
      const chip = reactionItem(page, goneMsg.id, `ce:${goneId}`);
      await waitFor(async () => (await chip.count()) === 1, `${label} reaction chip survives emoji deletion`, 8000, 100);
      await waitFor(
        async () => (await chip.locator(".reaction-missing").count()) === 1,
        `${label} reaction chip shows missing placeholder`,
        8000,
        100
      );
      assertEqual(await chip.locator("img.reaction-custom-img").count(), 0, `${label} no broken reaction image`);
    }

    // Deleted emoji is gone from reaction menus and the picker, and from the API library.
    const menuNoGone = (await openReactionMenu(ap, goneMsg.id)).menu;
    assertEqual(await menuNoGone.locator(`.emoji-pick-custom[data-emoji-id="${goneId}"]`).count(), 0, "deleted emoji not in reaction menu");
    assertEqual(await menuNoGone.locator(`.emoji-pick-custom[data-emoji-id="${partyId}"]`).count(), 1, "remaining emoji still in menu");
    await ap.keyboard.press("Escape");
    await openEmojiPicker(ap);
    await pickerTab(ap, "server");
    assertEqual(await ap.locator(`button[data-emoji-id="${goneId}"]`).count(), 0, "deleted emoji absent from server picker");
    assertEqual(await ap.locator('[data-emoji-section="server-all"] [data-emoji-id]').count(), 2, "two emojis remain in picker");
    await closePicker(ap);
    const lib = await apiJson(base, "/api/emojis", { token: owner.token });
    assert(!lib.json.emojis.some((e) => e.id === goneId), "deleted emoji absent from manager library");

    await ctx.shot(ap, "09-reply-edit-deleted");
    return "reply/edit payloads carry stable ids; edit prefill uses :shortcode:; deleted emoji shows localized fallback and missing reaction chip";
  });
}
