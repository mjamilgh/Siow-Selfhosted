#!/usr/bin/env node
// Social experience unit checks: mentions, typing leases, synthesized sounds
// (mocked Web Audio, no microphone) and EN/FA dictionary parity.
// Node 24 imports the TypeScript modules directly (type stripping).
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  MENTION_BOT_ID,
  normalizeMentionText,
  findMentionQuery,
  filterMentionCandidates,
  applyMention,
  toEditableMentionText,
  tokenizeMentions,
  mentionLabel,
  extractMentionIds,
} from "../src/lib/mentions.ts";
import {
  TypingController,
  visibleTypingUsers,
  TYPING_TTL_MS,
  TYPING_MAX_USERS,
} from "../src/lib/typing.ts";
import {
  SoundManager,
  soundSettings,
  mergeSoundSettings,
  voiceActivitySoundKey,
  SOUND_EVENT_KEYS,
  DEFAULT_SOUNDS,
} from "../src/lib/sound.ts";
import { en, fa } from "../src/i18n/dictionaries.ts";
import { socialErrorKey } from "../src/lib/socialError.ts";

function makeCounter() {
  let count = 0;
  return {
    ok(cond, message) {
      count += 1;
      assert.ok(cond, message);
    },
    eq(actual, expected, message) {
      count += 1;
      assert.deepStrictEqual(actual, expected, message);
    },
    get count() {
      return count;
    },
  };
}

function section(name, counter) {
  console.log(`${name}: ${counter.count}/${counter.count} checks passed`);
}

// ============================================================================
// Mentions
// ============================================================================
{
  const t = makeCounter();
  const users = [
    { id: "u1", username: "ali_dev", display_name: "Ali", avatar_color: "#111111", online: true },
    { id: "u2", username: "alireza", display_name: "Ali Reza", avatar_color: "#222222", online: false },
    { id: "u3", username: "ali2026", display_name: "Alireza", avatar_color: "#333333", online: true },
    { id: "u4", username: "sara", display_name: "Sara", avatar_color: "#444444", online: true },
    { id: "me", username: "me_user", display_name: "Me", avatar_color: "#555555", online: true },
    { id: MENTION_BOT_ID, username: "siow_music", display_name: "Siow Music", avatar_color: "#1abc9c", online: true },
    { id: "u5", username: "ghost", display_name: "Ghost", avatar_color: "#666666", online: true, banned: true },
    { id: "u6", username: "kicked1", display_name: "Kicked", avatar_color: "#777777", online: true, kicked: true },
    { id: "fa1", username: "p_fa1", display_name: "علی رضایی", avatar_color: "#888888", online: false },
    { id: "fa2", username: "p_fa2", display_name: "علی", avatar_color: "#999999", online: true },
    { id: "fa3", username: "kian", display_name: "كيان", avatar_color: "#aaaaaa", online: false },
  ];
  const ids = (list) => list.map((u) => u.id);

  // ---- normalization
  t.eq(normalizeMentionText("  ALI  "), "ali", "lowercase + trim");
  t.eq(normalizeMentionText("علي"), normalizeMentionText("علی"), "Arabic yeh normalizes to Persian yeh");
  t.eq(normalizeMentionText("كيان"), normalizeMentionText("کیان"), "Arabic kaf/yeh normalize to Persian");
  t.eq(normalizeMentionText("علی\u200cرضایی"), "علی رضایی", "ZWNJ normalizes to a space");
  t.eq(normalizeMentionText("a   b"), "a b", "repeated whitespace collapses");

  // ---- findMentionQuery: triggers, boundaries, emails, punctuation, RTL, IME
  t.eq(findMentionQuery("", 0), null, "empty text has no query");
  t.eq(findMentionQuery("hello world", 5), null, "no @ has no query");
  t.eq(findMentionQuery("@", 1), { start: 0, end: 1, query: "" }, "bare @ opens the menu");
  t.eq(findMentionQuery("hello @al", 9), { start: 6, end: 9, query: "al" }, "basic @query");
  t.eq(findMentionQuery("hello @al", 8), { start: 6, end: 8, query: "a" }, "caret inside query");
  t.eq(findMentionQuery("hello @al there", 9), { start: 6, end: 9, query: "al" }, "text after caret is ignored");
  t.eq(findMentionQuery("hello @al there", 10), null, "trailing space closes the query");
  t.eq(findMentionQuery("hello @Al Re", 12), { start: 6, end: 12, query: "Al Re" }, "single space in display-name query");
  t.eq(findMentionQuery("hello @Al  Re", 13), null, "double space closes the query");
  t.eq(findMentionQuery("@" + "a".repeat(32), 33), { start: 0, end: 33, query: "a".repeat(32) }, "32 chars is accepted");
  t.eq(findMentionQuery("@" + "a".repeat(33), 34), null, "more than 32 chars is rejected");
  t.eq(findMentionQuery("ali@example.com", 15), null, "email local part does not trigger");
  t.eq(findMentionQuery("mail ali@example.com", 20), null, "email inside text does not trigger");
  t.eq(findMentionQuery("hello.@ali", 10), null, "dot before @ is not a boundary");
  t.eq(findMentionQuery("(@ali", 5), { start: 1, end: 5, query: "ali" }, "opening parenthesis is a boundary");
  t.eq(findMentionQuery("@ali, how are you", 5), null, "comma closes the query");
  t.eq(findMentionQuery("@ali!", 5), null, "exclamation mark closes the query");
  t.eq(findMentionQuery("@ali?", 5), null, "question mark closes the query");
  t.eq(findMentionQuery("@ali.", 5), { start: 0, end: 5, query: "ali." }, "dot stays in the query so dotted usernames can still match");
  t.eq(findMentionQuery("@ali_dev", 8), { start: 0, end: 8, query: "ali_dev" }, "underscore username");
  t.eq(findMentionQuery("@ali.dev", 8), { start: 0, end: 8, query: "ali.dev" }, "dot username");
  t.eq(findMentionQuery("ali@example.com @bo", 19), { start: 16, end: 19, query: "bo" }, "second @ after an email works");
  t.eq(findMentionQuery("سلام @علی بیا", 9), { start: 5, end: 9, query: "علی" }, "Persian display name query");
  t.eq(findMentionQuery("سلام @علی بیا", 10), null, "Persian trailing space closes the query");
  t.eq(findMentionQuery("سلام،@علی", 9), { start: 5, end: 9, query: "علی" }, "Persian comma is a boundary");
  t.eq(findMentionQuery("@علی\u200cرضایی", 10), { start: 0, end: 10, query: "علی\u200cرضایی" }, "ZWNJ allowed in query");
  t.eq(findMentionQuery("@ali\n", 5), null, "newline closes the query");
  t.eq(findMentionQuery("@al", -3), null, "negative caret clamps safely");
  t.eq(findMentionQuery("@al", 99), { start: 0, end: 3, query: "al" }, "caret past the end clamps");

  // ---- candidate filtering, ranking, authorization
  const aliMatches = filterMentionCandidates(users, "ali", { myId: "me" });
  t.eq(ids(aliMatches), ["u1", "u3", "u2"], "@ali matches all three Ali accounts (online tie-break first)");
  t.eq(aliMatches.map((u) => u.username), ["ali_dev", "ali2026", "alireza"], "usernames accompany display-name matches");
  t.eq(ids(filterMentionCandidates(users, "ALI", { myId: "me" })), ["u1", "u3", "u2"], "filtering is case-insensitive");
  t.eq(ids(filterMentionCandidates(users, "", { myId: "me" })).includes(MENTION_BOT_ID), false, "bot is never a candidate");
  t.eq(ids(filterMentionCandidates(users, "siow", { myId: "me" })), [], "query matching only the bot returns nothing");
  t.eq(ids(filterMentionCandidates(users, "ghost", { myId: "me" })), [], "banned users are excluded");
  t.eq(ids(filterMentionCandidates(users, "kicked", { myId: "me" })), [], "kicked users are excluded");
  t.eq(ids(filterMentionCandidates(users, "me", { myId: "me" })), [], "self is excluded");
  t.eq(ids(filterMentionCandidates(users, "me", {})), ["me"], "self is only excluded when myId is provided");
  t.eq(ids(filterMentionCandidates(users, "ali", { myId: "me", allowedIds: ["u2"] })), ["u2"], "allowedIds limits to authorized members");
  t.eq(ids(filterMentionCandidates(users, "ali", { myId: "me", allowedIds: [] })), [], "an empty allow-list means nobody is mentionable");
  t.eq(ids(filterMentionCandidates(users, "ali", { myId: "me", limit: 2 })), ["u1", "u3"], "limit caps the menu length");
  t.eq(ids(filterMentionCandidates(users, "رضایی", { myId: "me" })), ["fa1"], "Persian word substring match");
  t.eq(ids(filterMentionCandidates(users, "علی", { myId: "me" })), ["fa2", "fa1"], "exact Persian display name ranks before prefix");
  t.eq(ids(filterMentionCandidates(users, "علي", { myId: "me" })), ["fa2", "fa1"], "Arabic yeh query matches Persian names");
  t.eq(ids(filterMentionCandidates(users, "کیان", { myId: "me" })), ["fa3"], "Arabic kaf display name matches Persian query");
  t.eq(ids(filterMentionCandidates(users, "علی رضایی", { myId: "me" })), ["fa1"], "full Persian display name query");
  t.eq(ids(filterMentionCandidates(users, "sara", { myId: "me" })), ["u4"], "plain username match");
  t.eq(ids(filterMentionCandidates(users, "zzz", { myId: "me" })), [], "no match returns empty");

  // ---- insertion
  const r1 = applyMention("سلام @al بیا", { start: 5, end: 8, query: "al" }, { id: "u1" });
  t.eq(r1, { text: "سلام <@u1> بیا", caret: 10 }, "Persian sentence keeps the stable <@id> token and existing space");
  const r2 = applyMention("hello @al", { start: 6, end: 9, query: "al" }, { id: "u1" });
  t.eq(r2, { text: "hello <@u1> ", caret: 12 }, "end insertion appends a trailing space");
  const r3 = applyMention("@alhello", { start: 0, end: 3, query: "al" }, { id: "u1" });
  t.eq(r3, { text: "<@u1> hello", caret: 6 }, "mid-word insertion adds a separating space");
  const r4 = applyMention("@al  x", { start: 0, end: 3, query: "al" }, { id: "u1" });
  t.eq(r4, { text: "<@u1>  x", caret: 5 }, "existing whitespace is not doubled");
  const r5 = applyMention("@ali", { start: 0, end: 4, query: "ali" }, { id: "fa1" });
  t.eq(r5.text, "<@fa1> ", "stable id is used regardless of language");
  t.eq(r5.caret, 7, "caret lands after the token and space");
  t.eq(r5.text.slice(0, r5.caret), "<@fa1> ", "caret slice is exact");

  // ---- edit prefill
  t.eq(toEditableMentionText("سلام <@u1> بیا", users), "سلام @ali_dev بیا", "structured token edits as @username");
  t.eq(toEditableMentionText("<@u1><@u1>", users), "@ali_dev@ali_dev", "every known token is converted");
  t.eq(toEditableMentionText("<@missing> hi", users), "<@missing> hi", "unknown structured id is kept intact");
  t.eq(
    toEditableMentionText("<@fa2><@x1><@x2>", [
      { id: "fa2", username: "علی" },
      { id: "x1", username: "ab" },
      { id: "x2", username: "a".repeat(25) },
    ]),
    "<@fa2><@x1><@x2>",
    "non-legacy-parseable usernames keep the structured token"
  );
  t.eq(toEditableMentionText("plain text", users), "plain text", "plain text is untouched");

  // ---- tokenizing / rendering tokens
  const tokens = tokenizeMentions("سلام <@u1> بیا ویس", users);
  t.eq(tokens, [
    { type: "text", text: "سلام " },
    {
      type: "mention",
      userId: "u1",
      user: { id: "u1", username: "ali_dev", display_name: "Ali", avatar_color: "#111111" },
      raw: "<@u1>",
      legacy: false,
    },
    { type: "text", text: " بیا ویس" },
  ], "structured mention resolves to the real display name");
  t.eq(mentionLabel(tokens[1].user), "@Ali", "display label is @DisplayName");
  const renamed = tokenizeMentions("<@u1>", [{ id: "u1", username: "ali_dev", display_name: "Ali New", avatar_color: "#111111" }]);
  t.eq(renamed[0].legacy, false, "renamed user keeps the same stable id");
  t.eq(renamed[0].userId, "u1", "id survives a rename");
  t.eq(mentionLabel(renamed[0].user), "@Ali New", "renamed user renders the current display name");
  const deleted = tokenizeMentions("سلام <@u1>", []);
  t.eq(deleted[1], { type: "mention", userId: "u1", user: null, raw: "<@u1>", legacy: false }, "deleted user stays a safe mention token");
  t.eq(mentionLabel(deleted[1].user), "@?", "missing user falls back to a neutral label");
  t.eq(mentionLabel({ display_name: "  ", username: "only_user" }), "@only_user", "blank display name falls back to username");

  const legacy = tokenizeMentions("hey @alireza, ping @ALI_DEV!", users);
  t.eq(legacy, [
    { type: "text", text: "hey " },
    {
      type: "mention",
      userId: "u2",
      user: { id: "u2", username: "alireza", display_name: "Ali Reza", avatar_color: "#222222" },
      raw: "@alireza",
      legacy: true,
    },
    { type: "text", text: ", ping " },
    {
      type: "mention",
      userId: "u1",
      user: { id: "u1", username: "ali_dev", display_name: "Ali", avatar_color: "#111111" },
      raw: "@ALI_DEV",
      legacy: true,
    },
    { type: "text", text: "!" },
  ], "historical @username mentions resolve to display names with original raw text");
  t.eq(mentionLabel(legacy[1].user), "@Ali Reza", "legacy mention shows the display name");
  t.eq(mentionLabel(legacy[3].user), "@Ali", "legacy mention match is case-insensitive");

  const email = tokenizeMentions("mail ali@example.com and @unknown", users);
  t.eq(email, [{ type: "text", text: "mail ali@example.com and @unknown" }], "emails and unknown handles stay plain text");
  const paren = tokenizeMentions("(@alireza)", users);
  t.eq(paren.length, 3, "parenthesized legacy mention splits into text/mention/text");
  t.eq(paren[1].user.id, "u2", "parenthesized mention resolves");
  t.eq(paren[1].raw, "@alireza", "closing punctuation is not part of the token");
  t.eq(paren[2].text, ")", "closing punctuation stays text");
  const shortLegacy = tokenizeMentions("@ab @alireza", users);
  t.eq(shortLegacy.filter((x) => x.type === "mention").length, 1, "legacy handles shorter than 3 chars stay text");

  const mixed = tokenizeMentions("@alireza <@u1> <@missing>", users);
  t.eq(mixed.map((x) => x.type), ["mention", "text", "mention", "text", "mention"], "legacy and structured mentions mix in one message");
  t.eq(mixed[0].userId, "u2", "legacy part resolves");
  t.eq(mixed[1].text, " ", "separator preserved");
  t.eq(mixed[2].userId, "u1", "structured part resolves");
  t.eq(mixed[3].text, " ", "second separator preserved");
  t.eq(mixed[4].user, null, "unknown structured part stays safe");

  const html = tokenizeMentions("<@u1> <img src=x onerror=alert(1)> <@u1>", users);
  t.eq(html.length, 3, "HTML-like text is not parsed as markup");
  t.eq(html[1], { type: "text", text: " <img src=x onerror=alert(1)> " }, "HTML-like text stays a text token");
  t.eq(tokenizeMentions("<script>alert(1)</script>", users), [{ type: "text", text: "<script>alert(1)</script>" }], "script tags remain inert text");
  t.eq(tokenizeMentions("<@u 1> <@> <@u1", users), [{ type: "text", text: "<@u 1> <@> <@u1" }], "malformed structured tokens stay text");
  const adjacent = tokenizeMentions("<@u1><@missing> hi", users);
  t.eq(adjacent.map((x) => x.type), ["mention", "mention", "text"], "adjacent structured tokens split correctly");
  t.eq(adjacent[2].text, " hi", "text after adjacent tokens is preserved");

  t.eq(extractMentionIds("<@u1> <@u2> <@u1>"), ["u1", "u2"], "extractMentionIds dedupes preserving order");
  t.eq(extractMentionIds("no mentions @ali"), [], "extractMentionIds ignores legacy text");
  t.eq(tokenizeMentions("", users), [], "empty content produces no tokens");

  section("mentions", t);
}

// ============================================================================
// Typing controller + visible typing users
// ============================================================================
{
  const t = makeCounter();

  class FakeClock {
    constructor() {
      this.now = 0;
      this.nextId = 1;
      this.tasks = new Map();
    }
    setTimer = (fn, ms) => {
      const id = this.nextId++;
      this.tasks.set(id, { fn, due: this.now + ms });
      return id;
    };
    clearTimer = (id) => {
      this.tasks.delete(id);
    };
    advance(ms) {
      const target = this.now + ms;
      let guard = 0;
      for (;;) {
        let nextEntry = null;
        for (const [id, task] of this.tasks) {
          if (task.due > target) continue;
          if (!nextEntry || task.due < nextEntry.task.due || (task.due === nextEntry.task.due && id < nextEntry.id)) {
            nextEntry = { id, task };
          }
        }
        if (!nextEntry) break;
        this.tasks.delete(nextEntry.id);
        this.now = nextEntry.task.due;
        nextEntry.task.fn();
        if (++guard > 2000) throw new Error("timer loop did not settle");
      }
      this.now = target;
    }
    get pending() {
      return this.tasks.size;
    }
  }

  function setup(options = {}) {
    const clock = new FakeClock();
    const sent = [];
    const state = { online: true, failAt: -1 };
    const controller = new TypingController(
      (event) => {
        sent.push({ ...event, t: clock.now });
        if (sent.length === state.failAt) return false;
        return state.online;
      },
      {
        refreshMs: options.refreshMs,
        now: options.useRealNow ? undefined : () => clock.now,
        setTimer: options.setTimer ?? clock.setTimer,
        clearTimer: options.clearTimer ?? clock.clearTimer,
      }
    );
    return { clock, sent, state, controller };
  }

  t.eq(TYPING_TTL_MS, 5000, "client TTL matches the 5 s server lease");
  t.eq(TYPING_MAX_USERS, 8, "typing list is capped for stable layout");

  // Immediate start, throttle, refresh on timer.
  {
    const { clock, sent, controller } = setup();
    t.eq(controller.isActive, false, "controller starts idle");
    controller.start("");
    t.eq(sent.length, 0, "empty channel id is ignored");
    controller.stop();
    t.eq(sent.length, 0, "stop before start sends nothing");

    controller.start("general");
    t.eq(sent, [{ type: "typing.start", channel_id: "general", t: 0 }], "first keystroke sends typing.start immediately");
    t.eq(controller.isActive, true, "active after start");
    t.eq(controller.activeChannelId, "general", "active channel recorded");
    t.eq(controller.startCount, 1, "startCount counts sent starts");
    t.eq(clock.pending, 1, "one refresh timer scheduled");

    controller.start("general");
    controller.start("general");
    t.eq(sent.length, 1, "keystrokes inside the refresh window do not resend");

    clock.advance(1999);
    t.eq(sent.length, 1, "no refresh before refreshMs");
    clock.advance(1);
    t.eq(sent, [
      { type: "typing.start", channel_id: "general", t: 0 },
      { type: "typing.start", channel_id: "general", t: 2000 },
    ], "refresh fires at 2 s");
    t.eq(controller.startCount, 2, "refresh increments startCount");

    // Continuous typing must NOT postpone the refresh timer (server lease is 5 s).
    for (let i = 0; i < 50; i++) {
      clock.advance(100);
      controller.start("general");
    }
    t.eq(sent.map((e) => e.t), [0, 2000, 4000, 6000], "continuous typing refreshes every 2 s");
    t.eq(sent.every((e) => e.channel_id === "general"), true, "all frames target the active channel");
    t.eq(controller.stopCount, 0, "no stop sent while typing");

    // Host timer fires slightly early: wait only for the remainder.
    const before = controller.startCount;
    clock.now = 6000 + 1990; // pretend the timer callback was early
    // Drive the pending callback manually with an early clock by advancing normally is not possible,
    // so assert the fallback via a custom early-firing timer in a separate controller below.

    controller.stop();
    t.eq(sent[sent.length - 1], { type: "typing.stop", channel_id: "general", t: 6000 + 1990 + 0 }, "stop uses the active channel");
    t.eq(controller.stopCount, 1, "stopCount incremented once");
    t.eq(controller.isActive, false, "inactive after stop");
    t.eq(controller.activeChannelId, null, "active channel cleared after stop");
    t.eq(clock.pending, 0, "stop clears the refresh timer");
    const lenAfterStop = sent.length;
    controller.stop();
    t.eq(sent.length, lenAfterStop, "second stop is not sent");
    clock.advance(10000);
    t.eq(sent.length, lenAfterStop, "no refresh after stop");
    t.ok(before >= 2, "premature-timer placeholder kept the controller state sane");
  }

  // Early timer firing waits only the remainder (no unnecessary 2 s drift).
  {
    const sent = [];
    let now = 0;
    let timerFn = null;
    let timerAt = 0;
    const controller = new TypingController(
      (event) => {
        sent.push({ ...event, t: now });
        return true;
      },
      {
        refreshMs: 2000,
        now: () => now,
        setTimer: (fn, ms) => {
          timerFn = fn;
          timerAt = now + ms;
          return 1;
        },
        clearTimer: () => {},
      }
    );
    controller.start("general");
    t.eq(timerAt, 2000, "initial refresh due at 2 s");
    now = 1950; // callback runs 50 ms early
    const fire = timerFn;
    timerFn = null;
    fire();
    t.eq(sent.length, 1, "early callback does not send before refreshMs");
    t.eq(timerAt, 2000, "early callback reschedules for the 50 ms remainder");
    now = 2000;
    const fireAgain = timerFn;
    timerFn = null;
    fireAgain();
    t.eq(sent, [
      { type: "typing.start", channel_id: "general", t: 0 },
      { type: "typing.start", channel_id: "general", t: 2000 },
    ], "remainder timer refreshes exactly at 2 s");
    t.eq(timerAt, 4000, "next refresh scheduled 2 s after the successful refresh");
    controller.reset();
  }

  // Inactivity: stop refreshing and send typing.stop ~5 s after the last keystroke.
  {
    const { clock, sent, controller } = setup();
    controller.start("general");
    t.eq(sent.map((e) => [e.type, e.t]), [["typing.start", 0]], "inactivity lease starts at t=0");
    clock.advance(2000);
    clock.advance(2000);
    t.eq(sent.map((e) => e.t), [0, 2000, 4000], "lease refreshes at 2 s and 4 s while idle under the TTL");
    t.eq(controller.isActive, true, "still active before the inactivity TTL elapses");
    clock.advance(2000);
    t.eq(sent.map((e) => [e.type, e.t]), [
      ["typing.start", 0],
      ["typing.start", 2000],
      ["typing.start", 4000],
      ["typing.stop", 6000],
    ], "inactivity sends typing.stop on the first refresh tick after 5 s without input");
    t.eq(controller.isActive, false, "inactivity stop deactivates the controller");
    t.eq(controller.stopCount, 1, "inactivity stop counted once");
    t.eq(clock.pending, 0, "inactivity stop clears the refresh timer");
    clock.advance(10000);
    t.eq(sent.length, 4, "no frames after the inactivity stop");

    // A keystroke just before the TTL keeps the lease alive without an extra frame.
    const second = setup();
    second.controller.start("general");
    second.clock.advance(4500); // timer refreshes at 2000 and 4000
    second.controller.start("general"); // input at 4500 resets the idle clock, no frame yet
    t.eq(second.sent.map((e) => e.t), [0, 2000, 4000], "keystroke inside the refresh window does not resend");
    second.clock.advance(1500); // t=6000, 1.5 s since the last input
    second.clock.advance(2000); // t=8000, 3.5 s since the last input
    second.clock.advance(2000); // t=10000, 5.5 s since the last input -> stop
    t.eq(second.sent.map((e) => [e.type, e.t]), [
      ["typing.start", 0],
      ["typing.start", 2000],
      ["typing.start", 4000],
      ["typing.start", 6000],
      ["typing.start", 8000],
      ["typing.stop", 10000],
    ], "idle stop happens on the first tick at/after ttlMs since last input");
    t.eq(second.controller.isActive, false, "second controller inactive after idle stop");
  }

  // Keystroke that lands after refreshMs sends the refresh itself and resets the timer.
  {
    const { clock, sent, controller } = setup();
    controller.start("general");
    clock.now = 2100; // simulate a late keystroke before its timer callback ran
    controller.start("general");
    t.eq(sent, [
      { type: "typing.start", channel_id: "general", t: 0 },
      { type: "typing.start", channel_id: "general", t: 2100 },
    ], "keystroke after refreshMs sends a refresh");
    clock.advance(1999);
    t.eq(sent.length, 2, "old timer was replaced; no refresh at 2 s");
    clock.advance(1);
    t.eq(sent[2], { type: "typing.start", channel_id: "general", t: 4100 }, "next refresh follows the new lease time");
    controller.stop();
  }

  // Channel switch stops the old channel and starts the new one.
  {
    const { clock, sent, controller } = setup();
    controller.start("general");
    controller.start("random");
    t.eq(sent, [
      { type: "typing.start", channel_id: "general", t: 0 },
      { type: "typing.stop", channel_id: "general", t: 0 },
      { type: "typing.start", channel_id: "random", t: 0 },
    ], "channel switch sends stop for the old channel then start for the new one");
    t.eq(controller.activeChannelId, "random", "new channel active");
    clock.advance(2000);
    t.eq(sent[3], { type: "typing.start", channel_id: "random", t: 2000 }, "refresh targets the new channel");
    controller.stop();
    t.eq(sent[4], { type: "typing.stop", channel_id: "random", t: 2000 }, "stop targets the new channel");
  }

  // Reset drops local state without sending anything.
  {
    const { clock, sent, controller } = setup();
    controller.start("general");
    controller.reset();
    t.eq(sent.length, 1, "reset sends no stop frame");
    t.eq(controller.isActive, false, "reset deactivates");
    t.eq(controller.activeChannelId, null, "reset clears channel");
    t.eq(clock.pending, 0, "reset clears timers");
    clock.advance(8000);
    t.eq(sent.length, 1, "no refresh after reset");
    controller.start("general");
    t.eq(sent.length, 2, "next keystroke starts a fresh lease");
    t.eq(sent[1].type, "typing.start", "fresh frame is a start");
    controller.stop();
  }

  // Failed start keeps the controller idle; failed refresh drops the lease.
  {
    const { clock, sent, state, controller } = setup();
    state.online = false;
    controller.start("general");
    t.eq(sent.length, 1, "attempt recorded");
    t.eq(controller.isActive, false, "failed start keeps controller idle");
    t.eq(controller.startCount, 0, "failed start is not counted");
    t.eq(clock.pending, 0, "failed start schedules no timer");
    clock.advance(5000);
    t.eq(sent.length, 1, "offline controller does not retry on its own");
    state.online = true;
    controller.start("general");
    t.eq(controller.isActive, true, "next keystroke after reconnect starts");
    t.eq(controller.startCount, 1, "successful start counted");
    clock.advance(1000);
    state.online = false;
    clock.advance(1000);
    t.eq(sent.length, 3, "refresh attempt fired at 2 s");
    t.eq(controller.isActive, false, "failed refresh drops local lease");
    t.eq(controller.activeChannelId, null, "failed refresh clears channel");
    t.eq(clock.pending, 0, "failed refresh schedules no timer");
    state.online = true;
    controller.start("general");
    t.eq(controller.isActive, true, "next keystroke after failed refresh starts over");
    t.eq(sent[sent.length - 1].type, "typing.start", "restart sends typing.start");
    controller.stop();
  }

  // refreshMs is clamped to a 250 ms floor.
  {
    const { clock, sent, controller } = setup({ refreshMs: 10 });
    controller.start("general");
    clock.advance(249);
    t.eq(sent.length, 1, "refreshMs below 250 ms is clamped");
    clock.advance(1);
    t.eq(sent.length, 2, "clamped refresh fires at 250 ms");
    t.eq(sent[1].t, 250, "clamped refresh time");
    controller.stop();
  }

  // Default timers work against the real clock.
  {
    const sent = [];
    const controller = new TypingController((event) => {
      sent.push(event);
      return true;
    });
    controller.start("general");
    controller.reset();
    t.eq(sent, [{ type: "typing.start", channel_id: "general" }], "default timer host works and reset clears it");
  }

  // visibleTypingUsers
  t.eq(visibleTypingUsers(null, "me"), [], "null users -> empty");
  t.eq(visibleTypingUsers(undefined, "me"), [], "undefined users -> empty");
  t.eq(visibleTypingUsers("bad", "me"), [], "non-array -> empty");
  t.eq(
    visibleTypingUsers(
      [
        { id: "a", username: "alice", display_name: "Alice", avatar_color: "#111111" },
        { id: "me", username: "me", display_name: "Me", avatar_color: "#000000" },
        { id: "siow-music-bot", username: "siow_music", display_name: "Siow Music", avatar_color: "#1abc9c" },
        { id: "a", username: "alice2", display_name: "Duplicate", avatar_color: "#222222" },
        { id: "b", username: "bob", display_name: "  ", avatar_color: "" },
        { id: "c" },
        { id: "" },
        null,
      ],
      "me"
    ),
    [
      { id: "a", username: "alice", display_name: "Alice", avatar_color: "#111111" },
      { id: "b", username: "bob", display_name: "bob", avatar_color: "" },
      { id: "c", username: "", display_name: "", avatar_color: "#38d9c7" },
    ],
    "visible typing users exclude self/bot/dupes/invalid and fill safe defaults"
  );
  const many = Array.from({ length: 12 }, (_, i) => ({
    id: `u${i}`,
    username: `user${i}`,
    display_name: `User ${i}`,
    avatar_color: "#123456",
  }));
  const capped = visibleTypingUsers(many, "me");
  t.eq(capped.length, 8, "typing users are capped at 8");
  t.eq(capped[0].id, "u0", "cap keeps the first entries in order");
  t.eq(capped[7].id, "u7", "cap keeps the eighth entry");
  t.eq(visibleTypingUsers(many, undefined).length, 8, "undefined myId still caps at 8");

  section("typing", t);
}

// ============================================================================
// Sound manager (mocked Web Audio) + sound preference normalization
// ============================================================================
{
  const t = makeCounter();
  const realNow = Date.now;
  const savedWindow = globalThis.window;
  let fakeNow = 100000;
  Date.now = () => fakeNow;

  const created = [];
  class MockAudioContext {
    constructor() {
      this.state = "running";
      this.currentTime = 0;
      this.destination = { kind: "destination" };
      this.gains = [];
      this.oscillators = [];
      this.resumeCalls = 0;
      this.closeCalls = 0;
      this.resumePending = false;
      this.resumeWaiters = [];
      created.push(this);
    }
    createGain() {
      const node = {
        connections: [],
        connect(target) {
          this.connections.push(target);
        },
        gain: {
          value: 1,
          events: [],
          setValueAtTime(v, at) {
            this.events.push(["set", v, at]);
          },
          exponentialRampToValueAtTime(v, at) {
            this.value = v;
            this.events.push(["ramp", v, at]);
          },
        },
      };
      this.gains.push(node);
      return node;
    }
    createOscillator() {
      const node = {
        type: "sine",
        connections: [],
        startedAt: null,
        stoppedAt: null,
        connect(target) {
          this.connections.push(target);
        },
        start(at) {
          this.startedAt = at;
        },
        stop(at) {
          this.stoppedAt = at;
        },
        frequency: {
          events: [],
          setValueAtTime(v, at) {
            this.events.push(["set", v, at]);
          },
          exponentialRampToValueAtTime(v, at) {
            this.events.push(["ramp", v, at]);
          },
        },
      };
      this.oscillators.push(node);
      return node;
    }
    resume() {
      this.resumeCalls += 1;
      if (this.resumePending) {
        return new Promise((resolve) => this.resumeWaiters.push(resolve));
      }
      this.state = "running";
      return Promise.resolve();
    }
    resolveResume() {
      this.resumePending = false;
      this.state = "running";
      for (const resolve of this.resumeWaiters.splice(0)) resolve();
    }
    close() {
      this.closeCalls += 1;
      this.state = "closed";
      return Promise.resolve();
    }
  }
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const base = () => soundSettings(undefined);
  const withPatch = (patch) => mergeSoundSettings(base(), patch);

  try {
    // ---- preference normalization + merging
    const defaults = base();
    t.eq(defaults, DEFAULT_SOUNDS, "soundSettings(undefined) equals the defaults");
    t.ok(defaults !== DEFAULT_SOUNDS, "normalized settings are a fresh object");
    t.ok(defaults.events !== DEFAULT_SOUNDS.events, "event map is cloned");
    defaults.events.mention = false;
    t.eq(DEFAULT_SOUNDS.events.mention, true, "mutating normalized prefs cannot corrupt defaults");
    t.eq(SOUND_EVENT_KEYS.length, 12, "all 12 sound events are declared");
    t.eq(SOUND_EVENT_KEYS.every((k) => typeof DEFAULT_SOUNDS.events[k] === "boolean" && DEFAULT_SOUNDS.events[k] === true), true, "every event defaults to enabled");

    const stored = soundSettings({ sounds: { volume: 0.25, events: { voiceJoin: false, bogus: false } } });
    t.eq(stored.enabled, true, "legacy settings without sounds default to enabled");
    t.eq(stored.volume, 0.25, "stored volume is kept");
    t.eq(stored.respectDnd, true, "respectDnd defaults on");
    t.eq(stored.events.voiceJoin, false, "stored per-event toggle is kept");
    t.eq(stored.events.voiceLeave, true, "missing toggles default on");
    t.eq("bogus" in stored.events, false, "unknown stored event keys are ignored");
    t.eq(soundSettings({ sounds: { volume: 5 } }).volume, 1, "volume clamps to 1");
    t.eq(soundSettings({ sounds: { volume: -3 } }).volume, 0, "volume clamps to 0");
    t.eq(soundSettings({ sounds: { volume: Number.NaN } }).volume, 0.6, "NaN volume falls back to default");
    t.eq(soundSettings(null).volume, 0.6, "null settings normalize safely");

    const patched = mergeSoundSettings(stored, { enabled: false, volume: 2, respectDnd: false, events: { mention: false } });
    t.eq(patched.enabled, false, "patch enabled");
    t.eq(patched.volume, 1, "patched volume clamps");
    t.eq(patched.respectDnd, false, "patch respectDnd");
    t.eq(patched.events.mention, false, "patch event toggle");
    t.eq(patched.events.voiceJoin, false, "base event toggles are kept");
    t.eq(patched.events.voiceLeave, true, "unspecified events stay on");
    t.eq(stored.enabled, true, "merge does not mutate the base");
    t.eq(stored.events.mention, true, "merge does not mutate base events");
    t.eq(mergeSoundSettings(stored, {}).volume, 0.25, "empty patch keeps base volume");
    t.eq(mergeSoundSettings(patched, { enabled: true, volume: -1 }).enabled, true, "enabled can be re-enabled");
    t.eq(mergeSoundSettings(patched, { enabled: true, volume: -1 }).volume, 0, "negative patch volume clamps");

    // ---- action mapping
    t.eq(voiceActivitySoundKey("joined", false), "voiceJoin", "remote join sound");
    t.eq(voiceActivitySoundKey("joined", true), "selfJoin", "self join sound");
    t.eq(voiceActivitySoundKey("left", false), "voiceLeave", "remote leave sound");
    t.eq(voiceActivitySoundKey("left", true), "selfLeave", "self leave sound");
    t.eq(voiceActivitySoundKey("disconnected", false), "voiceDisconnect", "remote disconnect sound");
    t.eq(voiceActivitySoundKey("disconnected", true), "selfDisconnect", "self disconnect sound");
    t.eq(voiceActivitySoundKey("reconnected", false), "voiceReconnect", "remote reconnect sound");
    t.eq(voiceActivitySoundKey("reconnected", true), "selfReconnect", "self reconnect sound");
    t.eq(voiceActivitySoundKey("share_started", false), "shareStart", "share start sound");
    t.eq(voiceActivitySoundKey("share_started", true), "shareStart", "self share start uses the share sound");
    t.eq(voiceActivitySoundKey("share_stopped", false), "shareStop", "share stop sound");
    t.eq(voiceActivitySoundKey("share_stopped", true), "shareStop", "self share stop uses the share sound");

    // ---- graceful behavior without Web Audio
    delete globalThis.window;
    {
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      t.eq(m.play("message"), false, "no window -> play is a no-op");
      m.unlock();
      m.preview("message");
      t.eq(m.playedCount, 0, "no window -> nothing scheduled");
      t.eq(m.isUnlocked, false, "no window -> not unlocked");
    }
    globalThis.window = {};
    {
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      t.eq(m.play("mention"), false, "window without AudioContext -> no-op");
      m.preview("mention");
      t.eq(m.playedCount, 0, "missing AudioContext schedules nothing");
    }
    globalThis.window = {
      AudioContext: class {
        constructor() {
          throw new Error("audio blocked");
        }
      },
    };
    {
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      t.eq(m.play("mention"), false, "AudioContext constructor failure is handled");
      m.unlock();
      m.preview("mention");
      t.eq(m.playedCount, 0, "throwing AudioContext schedules nothing");
    }

    // From here on a working mock context is available.
    globalThis.window = { AudioContext: MockAudioContext };
    created.length = 0;

    // ---- every event plays with its own synthesized recipe; dedicated context only
    {
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      for (const key of SOUND_EVENT_KEYS) {
        t.eq(m.play(key), true, `event ${key} plays`);
      }
      t.eq(m.playedCount, 12, "all 12 events scheduled");
      t.eq(m.playedKeys, [...SOUND_EVENT_KEYS], "played keys log matches");
      t.eq(created.length, 1, "one dedicated SoundManager AudioContext is lazily created");
      const ctx = created[0];
      t.eq(ctx.gains[0].gain.value, 0.6, "master gain uses default volume");
      t.eq(ctx.gains[0].connections[0], ctx.destination, "master gain connects to the local destination only");
      t.ok(ctx.oscillators.length >= 15, "tone recipes created oscillators");
      t.ok(
        ctx.oscillators.every((o) => o.connections.length === 1 && ctx.gains.includes(o.connections[0])),
        "oscillators connect only to their envelope gain nodes"
      );
      t.ok(
        ctx.oscillators.every((o) => typeof o.startedAt === "number" && o.stoppedAt > o.startedAt),
        "every oscillator has a short finite schedule"
      );
      t.ok(
        ctx.oscillators.every((o) => o.stoppedAt - o.startedAt <= 0.5),
        "all tones are short (<= 0.5 s)"
      );
      t.ok(
        ctx.gains.slice(1).every((g) => g.connections.length === 1 && g.connections[0] === ctx.gains[0]),
        "tone envelopes connect only into the SoundManager master gain"
      );
      t.eq(ctx.gains[0].gain.value, m.isUnlocked ? 0.6 : -1, "sound manager reports unlocked after first play");
    }

    // ---- dedupe windows
    {
      created.length = 0;
      fakeNow = 200000;
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      t.eq(m.play("mention", { dedupeKey: "msg:1" }), true, "first mention plays");
      fakeNow += 1799;
      t.eq(m.play("mention", { dedupeKey: "msg:1" }), false, "duplicate inside 1.8 s is dropped");
      t.eq(m.play("mention", { dedupeKey: "msg:2" }), true, "different dedupe key still plays");
      fakeNow += 1;
      t.eq(m.play("mention", { dedupeKey: "msg:1" }), true, "duplicate allowed after the dedupe window");
      t.eq(m.playedCount, 3, "only three tones scheduled");

      fakeNow = 300000;
      t.eq(m.play("message", { dedupeKey: "m:short", dedupeWindowMs: 500 }), true, "custom dedupe window first play");
      fakeNow += 499;
      t.eq(m.play("message", { dedupeKey: "m:short", dedupeWindowMs: 500 }), false, "custom dedupe window still blocks at 499 ms");
      fakeNow += 1;
      t.eq(m.play("message", { dedupeKey: "m:short", dedupeWindowMs: 500 }), true, "custom dedupe window expires at 500 ms");

      // A rejected play must not consume the dedupe key.
      const m2 = new SoundManager();
      m2.arm();
      m2.configure(withPatch({ enabled: false }), false);
      t.eq(m2.play("message", { dedupeKey: "k" }), false, "disabled manager drops the event");
      m2.configure(base(), false);
      t.eq(m2.play("message", { dedupeKey: "k" }), true, "dropped event did not consume its dedupe key");
    }

    // ---- grouping of rapid events
    {
      created.length = 0;
      fakeNow = 400000;
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      t.eq(m.play("voiceJoin", { groupKey: "voice-join:lobby", groupWindowMs: 400 }), true, "first grouped join plays");
      fakeNow += 100;
      t.eq(m.play("voiceJoin", { groupKey: "voice-join:lobby", groupWindowMs: 400 }), false, "rapid second join in the same channel is grouped");
      t.eq(m.play("voiceJoin", { groupKey: "voice-join:other", groupWindowMs: 400 }), true, "a different channel is a separate group");
      t.eq(m.play("voiceLeave", { groupKey: "voice-leave:lobby", groupWindowMs: 900 }), true, "another event family is a separate group");
      fakeNow += 299;
      t.eq(m.play("voiceJoin", { groupKey: "voice-join:lobby", groupWindowMs: 400 }), false, "still grouped at 399 ms");
      fakeNow += 1;
      t.eq(m.play("voiceJoin", { groupKey: "voice-join:lobby", groupWindowMs: 400 }), true, "group window expires at 400 ms");
      t.eq(m.play("message", { groupKey: "msg" }), true, "default group window first play");
      fakeNow += 599;
      t.eq(m.play("message", { groupKey: "msg" }), false, "default 600 ms group window blocks at 599 ms");
      fakeNow += 1;
      t.eq(m.play("message", { groupKey: "msg" }), true, "default 600 ms group window expires");
      t.eq(m.playedCount, 6, "grouping skipped exactly the grouped events");
    }

    // ---- preferences gates: master, volume, DND, per-event
    {
      created.length = 0;
      const m = new SoundManager();
      m.arm();
      m.configure(withPatch({ enabled: false }), false);
      t.eq(m.play("message"), false, "master off drops events");
      t.eq(m.preview === undefined, false, "preview remains available");
      m.configure(withPatch({ volume: 0 }), false);
      t.eq(m.play("message"), false, "zero volume drops events");
      m.configure(base(), true);
      t.eq(m.play("message"), false, "DND + respectDnd drops events");
      t.eq(m.play("mention"), false, "DND + respectDnd drops mentions too");
      m.configure(withPatch({ respectDnd: false }), true);
      t.eq(m.play("message"), true, "DND with respectDnd off still plays");
      t.eq(m.play("mention"), true, "DND with respectDnd off still plays mentions");
      m.configure(base(), false);
      t.eq(m.play("message", { dedupeKey: "dnd-retry" }), true, "not DND, normal play");
      m.configure(withPatch({ events: { message: false } }), false);
      t.eq(m.play("message"), false, "per-event toggle off drops only that event");
      t.eq(m.play("mention"), true, "other events still play");
      t.eq(m.playedCount, 4, "only allowed events were scheduled");
      const ctx = created[0];
      m.configure(withPatch({ volume: 0.2 }), false);
      t.eq(ctx.gains[0].gain.value, 0.2, "configure updates master gain");
      t.eq(m.play("message", { dedupeKey: "dnd-retry" }), false, "toggled-off event stays silent");
    }

    // ---- unlock, suspended/interrupted context behavior
    {
      created.length = 0;
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      t.eq(m.isUnlocked, false, "not unlocked before any gesture");
      m.unlock();
      t.eq(created.length, 1, "unlock creates the dedicated context");
      const ctx = created[0];
      t.eq(m.isUnlocked, true, "running context reports unlocked");
      ctx.state = "suspended";
      ctx.resumePending = true;
      m.unlock();
      t.eq(ctx.resumeCalls, 1, "unlock resumes a suspended context");
      t.eq(m.isUnlocked, false, "suspended context is not unlocked");
      ctx.resolveResume();
      t.eq(m.isUnlocked, true, "context reports unlocked after resume resolves");
    }
    {
      created.length = 0;
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      m.unlock();
      const ctx = created[0];
      ctx.state = "suspended";
      const tonesBefore = ctx.oscillators.length;
      t.eq(m.play("message"), false, "play into a suspended context is dropped");
      t.eq(ctx.resumeCalls, 1, "play attempts to resume a suspended context");
      t.eq(ctx.oscillators.length, tonesBefore, "no tone scheduled while suspended");
      t.eq(m.playedCount, 0, "dropped suspended event is not counted");
      ctx.state = "interrupted";
      t.eq(m.play("message"), false, "play into an interrupted context is dropped");
      t.eq(ctx.resumeCalls, 2, "interrupted context also attempts resume");
      t.eq(ctx.oscillators.length, tonesBefore, "no burst after interrupted context");
      ctx.state = "running";
      t.eq(m.play("message"), true, "play works again once the context runs");
      t.eq(m.playedCount, 1, "only the running-context event played");
    }

    // ---- teardown and re-arm
    {
      created.length = 0;
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      t.eq(m.play("message", { dedupeKey: "same" }), true, "pre-teardown play");
      const ctx = created[0];
      const count = m.playedCount;
      m.teardown();
      t.eq(m.isTornDown, true, "teardown marks the manager torn down");
      t.eq(m.isUnlocked, false, "torn down manager is locked");
      t.eq(ctx.state, "closed", "teardown closes the dedicated context");
      t.eq(ctx.closeCalls, 1, "close called once");
      t.eq(m.play("message", { dedupeKey: "same" }), false, "no play after teardown");
      t.eq(m.play("mention"), false, "no mention play after teardown");
      t.eq(m.playedCount, count, "teardown prevents further scheduling");
      m.unlock();
      m.preview("mention");
      t.eq(created.length, 1, "unlock/preview after teardown create no new context");
      t.eq(ctx.oscillators.length, 1, "preview after teardown schedules nothing");
      m.arm();
      t.eq(m.isTornDown, false, "arm clears the torn-down flag");
      t.eq(m.isUnlocked, false, "arm does not resurrect the old context");
      t.eq(m.play("message", { dedupeKey: "same" }), true, "play after re-arm creates a fresh context and dedupe state was cleared");
      t.eq(created.length, 2, "re-arm uses a fresh context");
      t.eq(created[1].state, "running", "fresh context is running");
    }

    // ---- preview bypasses gates and waits for resume (first click under autoplay policy)
    {
      created.length = 0;
      const m = new SoundManager();
      m.arm();
      m.configure(withPatch({ enabled: false, volume: 0.35, respectDnd: true, events: { mention: false } }), true);
      m.preview("mention");
      await flush();
      t.eq(created.length, 1, "preview creates the context");
      const ctx = created[0];
      t.eq(ctx.oscillators.length, 2, "preview ignores enabled/DND/event gates");
      t.eq(ctx.gains[0].gain.value, 0.35, "preview respects the configured volume");
      ctx.state = "suspended";
      ctx.resumePending = true;
      m.preview("voiceJoin");
      t.eq(ctx.oscillators.length, 2, "preview waits for resume before scheduling");
      t.eq(ctx.resumeCalls, 1, "preview requests resume");
      ctx.resolveResume();
      await flush();
      t.eq(ctx.oscillators.length, 4, "preview schedules after resume resolves");
      m.teardown();
      m.preview("voiceLeave");
      await flush();
      t.eq(ctx.oscillators.length, 4, "preview is inert after teardown");
    }

    // ---- removing window after context exists still allows teardown safely
    {
      created.length = 0;
      const m = new SoundManager();
      m.arm();
      m.configure(base(), false);
      t.eq(m.play("selfReconnect"), true, "self sound plays");
      const ctx = created[0];
      delete globalThis.window;
      m.teardown();
      t.eq(ctx.state, "closed", "teardown closes an existing context even if window is gone");
      globalThis.window = { AudioContext: MockAudioContext };
    }
  } finally {
    Date.now = realNow;
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  }

  section("sound", t);
}

// ============================================================================
// i18n parity for the new social keys (EN + FA)
// ============================================================================
{
  const t = makeCounter();
  const enKeys = Object.keys(en).sort();
  const faKeys = Object.keys(fa).sort();
  t.eq(faKeys, enKeys, "EN and FA dictionaries have identical key sets");
  const enOnly = enKeys.filter((k) => !(k in fa));
  const faOnly = faKeys.filter((k) => !(k in en));
  t.eq(enOnly, [], "no EN-only keys");
  t.eq(faOnly, [], "no FA-only keys");

  const newKeys = enKeys.filter(
    (k) =>
      k === "settings.tabSounds" ||
      k === "voice.activityLabel" ||
      k.startsWith("sounds.") ||
      k.startsWith("typing.") ||
      k.startsWith("mention.") ||
      k.startsWith("voice.notice.")
  );
  t.eq(newKeys.length, 57, "57 new social keys exist in both languages");
  t.eq(newKeys.every((k) => typeof en[k] === "string" && en[k].trim().length > 0), true, "every new EN string is non-empty");
  t.eq(newKeys.every((k) => typeof fa[k] === "string" && fa[k].trim().length > 0), true, "every new FA string is non-empty");
  t.eq(newKeys.every((k) => k !== en[k] && k !== fa[k]), true, "no new key leaks as its raw key value");
  t.eq(
    newKeys.every((k) => /[\u0600-\u06FF]/.test(fa[k])),
    true,
    "every new FA string contains Persian script"
  );
  t.eq(
    newKeys.filter((k) => en[k] === fa[k]).length,
    0,
    "no new FA string accidentally copies English"
  );
  const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  const mismatched = newKeys.filter((k) => JSON.stringify(placeholders(en[k])) !== JSON.stringify(placeholders(fa[k])));
  t.eq(mismatched, [], "interpolation placeholders match between EN and FA");
  for (const k of newKeys) {
    const enPh = placeholders(en[k]);
    const expected = k === "sounds.volumeValue" ? ["percent"]
      : k === "sounds.previewAria" ? ["event"]
      : k === "typing.one" ? ["name"]
      : k === "typing.two" ? ["first", "second"]
      : k === "typing.many" ? ["count"]
      : /^voice\.notice\.(joined|left|disconnected|reconnected)$/.test(k) ? ["channel", "name"]
      : /^voice\.notice\.(share_started|share_stopped)$/.test(k) ? ["name"]
      : [];
    t.eq(enPh, expected, `placeholders for ${k}`);
  }
  for (const key of SOUND_EVENT_KEYS) {
    t.ok(typeof en[`sounds.event.${key}`] === "string" && en[`sounds.event.${key}`].length > 0, `EN label for sound event ${key}`);
    t.ok(typeof fa[`sounds.event.${key}`] === "string" && fa[`sounds.event.${key}`].length > 0, `FA label for sound event ${key}`);
  }
  for (const action of ["joined", "left", "disconnected", "reconnected", "share_started", "share_stopped"]) {
    t.ok(typeof en[`voice.notice.${action}`] === "string" && en[`voice.notice.${action}`].includes("{name}"), `EN voice notice ${action}`);
    t.ok(typeof fa[`voice.notice.${action}`] === "string" && fa[`voice.notice.${action}`].includes("{name}"), `FA voice notice ${action}`);
  }
  t.eq(enKeys.length, faKeys.length, "dictionary sizes match");
  // Later features (Emoji & GIF Center) add their own keys on top of the 786-key
  // baseline; the 57 social keys above are still asserted exactly.
  t.ok(enKeys.length >= 786, "dictionary still contains the full existing key set plus the 57 social keys and later additive keys");

  section("i18n", t);
}

// ============================================================================
// Friends & Direct Messages: translations, error mapping and RTL/LTR markers
// ============================================================================
{
  const t = makeCounter();
  const keys = Object.keys(en);
  const friendsKeys = keys.filter((k) => k.startsWith("friends."));
  const dmKeys = keys.filter((k) => k.startsWith("dm."));
  t.ok(friendsKeys.length >= 45, `friends.* keys present (${friendsKeys.length})`);
  t.ok(dmKeys.length >= 28, `dm.* keys present (${dmKeys.length})`);
  for (const key of ["profile.messageDm", "profile.addFriend"]) {
    t.ok(typeof en[key] === "string" && en[key].trim().length > 0, `${key} EN exists`);
    t.ok(typeof fa[key] === "string" && /[\u0600-\u06FF]/.test(fa[key]), `${key} FA exists`);
  }
  const socialKeys = [...friendsKeys, ...dmKeys];
  t.eq(socialKeys.filter((k) => !(k in fa)).length, 0, "every friends/dm key exists in FA");
  t.eq(socialKeys.filter((k) => typeof en[k] !== "string" || !en[k].trim()).length, 0, "every EN friends/dm string is non-empty");
  t.eq(socialKeys.filter((k) => typeof fa[k] !== "string" || !fa[k].trim()).length, 0, "every FA friends/dm string is non-empty");
  t.eq(socialKeys.filter((k) => !/[\u0600-\u06FF]/.test(fa[k])).length, 0, "every FA friends/dm string is Persian");
  const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  t.eq(
    socialKeys.filter((k) => JSON.stringify(placeholders(en[k])) !== JSON.stringify(placeholders(fa[k]))),
    [],
    "friends/dm interpolation placeholders match between EN and FA"
  );
  t.eq(placeholders(en["friends.friendCount"]), ["count"], "friends.friendCount placeholder");
  t.eq(placeholders(en["friends.pendingCount"]), ["count"], "friends.pendingCount placeholder");
  t.eq(placeholders(en["friends.moreActions"]), ["name"], "friends.moreActions placeholder");
  t.eq(placeholders(en["dm.unreadSummary"]), ["count"], "dm.unreadSummary placeholder");
  t.eq(placeholders(en["dm.placeholder"]), ["name"], "dm.placeholder placeholder");
  t.eq(placeholders(en["dm.emptyTitle"]), ["name"], "dm.emptyTitle placeholder");
  t.eq(placeholders(en["dm.emptyBody"]), ["name"], "dm.emptyBody placeholder");

  // Every server-side social/DM error string maps to an existing localized key.
  const serverErrors = [
    ["you cannot add yourself as a friend", "friends.errSelf"],
    ["you are already friends", "friends.errAlready"],
    ["you cannot send a friend request to this user", "friends.errBlocked"],
    ["you cannot accept this friend request", "friends.errBlocked"],
    ["you cannot block yourself", "friends.errSelf"],
    ["user not found", "friends.errNotFound"],
    ["friend request not found", "friends.errNotFound"],
    ["friend request is no longer pending", "friends.errPending"],
    ["enter a valid username", "friends.errUsername"],
    ["too many lookups, slow down", "friends.errRate"],
    ["too many friend requests, slow down", "friends.errRate"],
    ["you cannot message yourself", "dm.errSelf"],
    ["you cannot start a conversation with this user", "dm.errBlocked"],
    ["you cannot send messages in this conversation", "dm.errBlocked"],
    ["you must be friends to start a direct message", "dm.errNotFriends"],
    ["you can only message friends", "dm.errNotFriends"],
    ["message is too long (max 4000 characters)", "dm.errTooLong"],
    ["message is empty", "dm.errEmpty"],
    ["too many attachments (max 10)", "dm.errTooMany"],
    ["attachment is invalid or already used", "dm.errAttachment"],
    ["duplicate attachment", "dm.errAttachment"],
    ["conversation not found", "dm.errUnavailable"],
    ["you are sending messages too quickly", "dm.errRate"],
    ["you do not have permission to upload files in any channel", "dm.errUploadDenied"],
    ["file is too large", "chat.tooLarge"],
    ["something unexpected", "friends.errGeneric"],
  ];
  t.eq(
    serverErrors
      .filter(([raw, key]) => socialErrorKey(raw) !== key)
      .map(([raw, key]) => `${raw} -> ${socialErrorKey(raw)} (want ${key})`),
    [],
    "server error strings map to the expected i18n keys"
  );
  t.eq(
    serverErrors.filter(([, key]) => !(key in en) || !(key in fa)).length,
    0,
    "every mapped error key exists in EN and FA"
  );

  // RTL/LTR: social styles are loaded and use logical properties for direction safety.
  const stylesEntry = fs.readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  t.ok(stylesEntry.includes('@import "./styles/social.css";'), "social.css is imported by the app stylesheet");
  const socialCss = fs.readFileSync(new URL("../src/styles/social.css", import.meta.url), "utf8");
  t.ok(/padding-inline/.test(socialCss), "social.css uses logical inline padding");
  t.ok(/inset-inline-end/.test(socialCss), "social.css positions menus with inset-inline-end");
  t.ok(/margin-inline-start/.test(socialCss), "social.css uses logical inline margins");
  t.ok(/text-align:\s*start/.test(socialCss), "social.css uses direction-aware text alignment");
  t.eq(/\b(?:left|right)\s*:/.test(socialCss), false, "social.css does not hard-code physical left/right offsets");
  const dmView = fs.readFileSync(new URL("../src/components/DmChatView.tsx", import.meta.url), "utf8");
  t.ok(dmView.includes('dir="ltr"'), "usernames in the DM header are pinned LTR inside RTL layout");
  t.ok(dmView.includes('dir="auto"'), "message text and display names use dir=auto for bidi isolation");
  t.ok(dmView.includes("trapTabKey"), "image lightbox traps keyboard focus");
  const sidebar = fs.readFileSync(new URL("../src/components/FriendsSidebar.tsx", import.meta.url), "utf8");
  t.ok(sidebar.includes("aria-current"), "friends/DM navigation exposes the active page to assistive tech");
  t.ok(sidebar.includes("aria-pressed") || sidebar.includes("aria-expanded"), "menu triggers expose their state");

  section("friends & DMs", t);
}

console.log("social unit: all checks passed");
