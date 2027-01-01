// Steps 1-3: owner emoji administration, realtime library sync, member permissions.
import {
  dictValue,
  assert,
  assertEqual,
  waitFor,
  apiJson,
  apiUploadEmoji,
  apiChannels,
  openAdminEmojis,
  closeModal,
  adminRowById,
  adminClearUpload,
  adminUpload,
  adminRename,
  adminToggle,
  adminDelete,
  openEmojiPicker,
  pickerTab,
  closePicker,
  openChannel,
} from "./helpers.mjs";
import { makePng, makeGif, makeSvg } from "./fixtures.mjs";

const norm = (s) => s.replace(/\s+/g, " ").trim();

export async function runAdminSteps(ctx, step) {
  const { owner, alice, base, tracker } = ctx;
  const ownerPage = owner.page;

  await step(1, "Owner admin emojis: validation, PNG/GIF upload, duplicates, rename, delete", async () => {
    await openAdminEmojis(ownerPage, "en");
    const empty = ownerPage.locator("[data-emoji-admin] .admin-empty");
    await empty.waitFor({ timeout: 10000 });
    assertEqual((await empty.innerText()).trim(), dictValue("en", "admin.emoji.empty"), "empty library message");
    assert(await ownerPage.locator("[data-emoji-upload-submit]").isDisabled(), "submit disabled without a file");

    // 1) SVG must be rejected by the server validator.
    const svgErr = await adminUpload(ownerPage, {
      file: { name: "bad.svg", mimeType: "image/svg+xml", buffer: makeSvg() },
      name: "Bad SVG",
      shortcode: "bad_svg",
      expect: "error",
    });
    assertEqual(svgErr, dictValue("en", "admin.emoji.errInvalidImage"), "SVG rejection message");
    assertEqual(await ownerPage.locator("[data-emoji-list]").count(), 0, "no rows after SVG rejection");

    // 2) Emoji uploads have no client-side byte ceiling (Issue 1): a valid
    // GIF larger than the old 512 KB cap is previewed and the submit button
    // stays enabled. It is uploaded for real in step 6 below.
    const largePartyGif = makeGif({
      width: 48,
      height: 48,
      frames: 3,
      commentBytes: 600_000,
      colors: [[240, 80, 140], [250, 210, 70], [80, 170, 240], [110, 210, 140]],
    });
    assert(largePartyGif.length > 512 * 1024, `large party GIF exceeds old 512 KB cap (${largePartyGif.length})`);
    ctx.buffers.partyLargeGif = largePartyGif;
    await adminClearUpload(ownerPage);
    await ownerPage.locator("[data-emoji-upload-input]").setInputFiles({
      name: "party.gif",
      mimeType: "image/gif",
      buffer: largePartyGif,
    });
    await ownerPage.locator(".emoji-admin-upload-preview").waitFor({ timeout: 5000 });
    assertEqual(await ownerPage.locator("[data-emoji-upload-error]").count(), 0, "no client-side byte-cap error for >512 KB emoji");
    assert(!(await ownerPage.locator("[data-emoji-upload-submit]").isDisabled()), "submit enabled for >512 KB emoji");
    await adminClearUpload(ownerPage);

    // 3) Valid PNG upload.
    const heartPng = makePng({ width: 64, height: 64, rgb: [220, 48, 80] });
    ctx.buffers.heartPng = heartPng;
    const heartId = await adminUpload(ownerPage, {
      file: { name: "heart.png", mimeType: "image/png", buffer: heartPng },
      name: "Siow Heart",
      shortcode: "siow_heart",
    });
    ctx.ids.heart = heartId;
    const heartText = norm(await adminRowById(ownerPage, heartId).innerText());
    assert(heartText.includes("Siow Heart"), "heart name in row");
    assert(heartText.includes(":siow_heart:"), "heart shortcode in row");
    assert(heartText.includes("Enabled"), "heart enabled badge");
    assert(heartText.includes("Static"), "PNG is static");
    assert(heartText.includes("PNG"), "heart mime shown");
    assert(heartText.includes("64×64"), "heart dimensions shown");
    assert(heartText.includes("0 message use(s) · 0 reaction use(s)"), "initial usage counters");
    assertEqual(await ownerPage.locator("[data-emoji-name-input]").inputValue(), "", "form cleared after success");

    // 4) Duplicate shortcode is rejected and the form keeps its values.
    const dupCodeErr = await adminUpload(ownerPage, {
      file: { name: "heart2.png", mimeType: "image/png", buffer: makePng({ width: 64, height: 64, rgb: [40, 180, 90] }) },
      name: "Another Heart",
      shortcode: "siow_heart",
      expect: "error",
    });
    assertEqual(dupCodeErr, dictValue("en", "admin.emoji.errShortcodeTaken"), "duplicate shortcode message");
    assertEqual(await ownerPage.locator("[data-emoji-name-input]").inputValue(), "Another Heart", "name kept after error");
    assertEqual(await ownerPage.locator("[data-emoji-shortcode-input]").inputValue(), "siow_heart", "shortcode kept after error");
    assertEqual(await ownerPage.locator(".emoji-admin-upload-preview").count(), 1, "file preview kept after error");

    // 5) Duplicate image bytes are rejected even under a new name/shortcode.
    const dupImgErr = await adminUpload(ownerPage, {
      file: { name: "heart_copy.png", mimeType: "image/png", buffer: heartPng },
      name: "Heart Copy",
      shortcode: "siow_heart2",
      expect: "error",
    });
    assertEqual(dupImgErr, dictValue("en", "admin.emoji.errDuplicateImage"), "duplicate image message");

    // 6) Large animated GIF upload (> old 512 KB cap) succeeds through the UI.
    const partyGif = largePartyGif;
    ctx.buffers.partyGif = partyGif;
    const partyId = await adminUpload(ownerPage, {
      file: { name: "party.gif", mimeType: "image/gif", buffer: partyGif },
      name: "Siow Party",
      shortcode: "siow_party",
    });
    ctx.ids.party = partyId;
    const partyText = norm(await adminRowById(ownerPage, partyId).innerText());
    assert(partyText.includes("Siow Party") && partyText.includes(":siow_party:"), "party row text");
    assert(partyText.includes("Enabled"), "party enabled");
    assert(partyText.includes("Animated"), "GIF is animated");
    assert(partyText.includes("GIF") && partyText.includes("48") && partyText.includes("48"), "party mime/dims");
    const partyList = (await apiJson(base, "/api/emojis", { token: owner.token })).json.emojis;
    const partyLib = partyList.find((e) => e.id === partyId);
    assert(partyLib && partyLib.size === partyGif.length, `large emoji stored full size (${partyLib?.size} vs ${partyGif.length})`);

    // 7) Rename and delete a temporary emoji through the inline UI.
    const tmpId = await adminUpload(ownerPage, {
      file: { name: "temp.png", mimeType: "image/png", buffer: makePng({ width: 32, height: 32, rgb: [30, 120, 220] }) },
      name: "Siow Temp",
      shortcode: "siow_tmp",
    });
    const tmpRow = adminRowById(ownerPage, tmpId);
    assert(norm(await tmpRow.innerText()).includes(":siow_tmp:"), "temp row before rename");
    await adminRename(ownerPage, tmpId, { name: "Siow Temp Renamed", shortcode: "siow_temp" });
    const renamedText = norm(await adminRowById(ownerPage, tmpId).innerText());
    assert(renamedText.includes("Siow Temp Renamed"), "renamed name shown");
    assert(renamedText.includes(":siow_temp:"), "renamed shortcode shown");
    assertEqual(await ownerPage.locator(`[data-emoji-admin-row="${tmpId}"]`).count(), 1, "renamed row present");
    await adminDelete(ownerPage, tmpId);
    assertEqual(
      await ownerPage.locator(`[data-emoji-admin-row="${tmpId}"]`).count(),
      0,
      "temp emoji removed after confirm"
    );
    // Remaining library: heart + party.
    assertEqual(await ownerPage.locator("[data-emoji-list] [data-emoji-admin-row]").count(), 2, "two emojis remain");

    await ctx.shot(ownerPage, "01-admin-emojis");
    return "SVG rejected; >512KB GIF accepted with no client byte cap; large party GIF + heart PNG uploaded; duplicates/rename/delete verified";
  });

  await step(2, "Realtime emoji.library.updated sync into a member picker without reload", async () => {
    await openChannel(alice.page, "general");
    await openEmojiPicker(alice.page);
    await pickerTab(alice.page, "server");
    await alice.page.locator('button[data-emoji-shortcode="siow_heart"]').waitFor({ timeout: 8000 });
    await alice.page.locator('button[data-emoji-shortcode="siow_party"]').waitFor({ timeout: 8000 });
    assertEqual(
      await alice.page.locator('[data-emoji-section="server-all"] [data-emoji-id]').count(),
      2,
      "member sees two enabled server emojis"
    );
    await alice.page.evaluate(() => {
      window.__e2eNoReload = "alice-realtime";
    });
    const wsBefore = tracker.ws.filter(
      (f) => f.label === "alice" && f.dir === "in" && f.payload.includes("emoji.library.updated")
    ).length;

    // Create -> appears live.
    const liveId = await adminUpload(ownerPage, {
      file: { name: "live.png", mimeType: "image/png", buffer: makePng({ width: 48, height: 48, rgb: [250, 170, 40] }) },
      name: "Siow Live",
      shortcode: "siow_live",
      existingIds: [ctx.ids.heart, ctx.ids.party],
    });
    ctx.ids.live = liveId;
    await alice.page.locator(`button[data-emoji-id="${liveId}"][data-emoji-shortcode="siow_live"]`).waitFor({ timeout: 8000 });
    assertEqual(
      await alice.page.locator('[data-emoji-section="server-all"] [data-emoji-id]').count(),
      3,
      "live emoji appeared in open member picker"
    );
    await ctx.shot(alice.page, "02-realtime-library");

    // Rename -> shortcode updates live.
    await adminRename(ownerPage, liveId, { name: "Siow Live Renamed", shortcode: "siow_live2" });
    await alice.page
      .locator(`button[data-emoji-id="${liveId}"][data-emoji-shortcode="siow_live2"]`)
      .waitFor({ timeout: 8000 });
    assertEqual(
      await alice.page.locator('button[data-emoji-shortcode="siow_live"]').count(),
      0,
      "old shortcode cell gone after rename"
    );

    // Disable -> hidden from picker.
    await adminToggle(ownerPage, liveId, false);
    await waitFor(
      async () => (await alice.page.locator(`button[data-emoji-id="${liveId}"]`).count()) === 0,
      "disabled emoji removed from member picker",
      8000,
      100
    );
    assertEqual(
      await alice.page.locator('[data-emoji-section="server-all"] [data-emoji-id]').count(),
      2,
      "picker shows two enabled emojis while live is disabled"
    );

    // Enable -> reappears.
    await adminToggle(ownerPage, liveId, true);
    await alice.page
      .locator(`button[data-emoji-id="${liveId}"][data-emoji-shortcode="siow_live2"]`)
      .waitFor({ timeout: 8000 });

    // Delete -> gone.
    await adminDelete(ownerPage, liveId);
    await waitFor(
      async () => (await alice.page.locator(`button[data-emoji-id="${liveId}"]`).count()) === 0,
      "deleted emoji removed from member picker",
      8000,
      100
    );
    delete ctx.ids.live;

    assertEqual(
      await alice.page.evaluate(() => window.__e2eNoReload),
      "alice-realtime",
      "page was never reloaded during realtime sync"
    );
    const wsAfter = tracker.ws.filter(
      (f) => f.label === "alice" && f.dir === "in" && f.payload.includes("emoji.library.updated")
    );
    assert(wsAfter.length >= wsBefore + 4, "member WS received emoji.library.updated frames for each change");
    assert(wsAfter.some((f) => f.payload.includes("siow_live2")), "WS library event carried renamed shortcode");

    const ownerList = await apiJson(base, "/api/emojis", { token: owner.token });
    assertEqual(ownerList.status, 200, "owner emoji list");
    assert(!ownerList.json.emojis.some((e) => e.id === liveId), "deleted live emoji absent from API library");

    await closePicker(alice.page);
    return "create/rename/disable/enable/delete all synced over WS with no reload";
  });

  await step(3, "Member permission boundaries for emoji administration", async () => {
    // UI: ordinary members only see their own sessions tab.
    const adminLabel = dictValue("en", "admin.mySessionsTitle");
    const adminBtn = alice.page.locator(`.sidebar-bottom button[aria-label="${adminLabel}"]`);
    await adminBtn.waitFor({ timeout: 5000 });
    await adminBtn.click();
    const modal = alice.page.locator(".modal-backdrop .modal");
    await modal.waitFor({ timeout: 8000 });
    const tabs = modal.getByRole("tab");
    assertEqual(await tabs.count(), 1, "member admin modal has only the sessions tab");
    assertEqual(norm(await tabs.first().innerText()), dictValue("en", "admin.tabSessions"), "only sessions tab");
    assertEqual(
      await modal.getByRole("tab", { name: dictValue("en", "admin.tabEmojis"), exact: true }).count(),
      0,
      "no Emojis tab for ordinary member"
    );
    await closeModal(alice.page);

    // API: members can read the enabled library but cannot mutate it.
    const listRes = await apiJson(base, "/api/emojis", { token: alice.token });
    assertEqual(listRes.status, 200, "member GET /api/emojis");
    assert(Array.isArray(listRes.json.emojis), "library array");
    assertEqual(listRes.json.emojis.length, 2, "member sees only enabled emojis");
    assert(listRes.json.emojis.every((e) => e.enabled), "member library contains only enabled emojis");

    const uploadRes = await apiUploadEmoji(base, alice.token, {
      name: "Member Hack",
      shortcode: "member_hack",
      buffer: makePng({ width: 32, height: 32, rgb: [10, 200, 180] }),
      filename: "hack.png",
      mimeType: "image/png",
    });
    assertEqual(uploadRes.status, 403, "member POST /api/emojis forbidden");

    const patchRes = await apiJson(base, `/api/emojis/${ctx.ids.party}`, {
      method: "PATCH",
      token: alice.token,
      body: { enabled: false },
    });
    assertEqual(patchRes.status, 403, "member PATCH /api/emojis forbidden");

    const deleteRes = await apiJson(base, `/api/emojis/${ctx.ids.party}`, {
      method: "DELETE",
      token: alice.token,
    });
    assertEqual(deleteRes.status, 403, "member DELETE /api/emojis forbidden");

    const anonRes = await apiJson(base, "/api/emojis");
    assertEqual(anonRes.status, 401, "anonymous GET /api/emojis unauthorized");

    const ownerList = await apiJson(base, "/api/emojis", { token: owner.token });
    const party = ownerList.json.emojis.find((e) => e.id === ctx.ids.party);
    assert(party && party.enabled === true, "party emoji untouched after forbidden member mutations");
    assertEqual(ownerList.json.emojis.length, 2, "owner library still has 2 emojis");
    return "member admin modal limited to sessions; POST/PATCH/DELETE return 403";
  });
}
