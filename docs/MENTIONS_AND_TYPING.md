# Mentions & Typing Indicators

Last updated: 2026-12-22

This document describes the mention autocomplete/rendering work and the
ephemeral typing indicator system added by the Social Experience & Presence
work. Both features extend existing Siow systems (the existing `<@user-id>`
mention syntax, server-side mention resolution, unread/Inbox notifications, and
the authenticated WebSocket protocol); neither adds a new database table.

## 1. Mention syntax and parsing

The parser lives in `src/lib/mentions.ts` and is shared by the composer and
every renderer.

- **Structured mentions** keep the existing canonical form `<@user-id>`
  (`STRUCTURED_MENTION_RE = /<@([A-Za-z0-9_-]{1,64})>/g`). Autocomplete always
  inserts this form, so mentions survive display-name changes.
- **Legacy mentions** `@username` are still recognized for historical messages
  when they match a known non-bot user and sit on a valid boundary.
- **Never mentionable:** the synthetic Music Bot (`siow-music-bot`) and the
  local user themselves (autocomplete excludes both; the server's mention
  resolution already excludes self and bots). `@everyone` / `@here` are not
  implemented and never generate mention notifications.
- **Query detection** (`findMentionQuery(text, caret)`):
  - caret-aware; only an `@` at the start of the text or after whitespace /
    opening punctuation starts a query;
  - email-safe (`ali@example.com` never opens the menu because `@` is preceded
    by a word character);
  - query limited to 32 characters, no second `@`, no trailing space, no double
    spaces; letters/digits/marks/`_`/`-`/`.`/ZWNJ/space are allowed so Persian
    and other Unicode names work;
  - `normalizeMentionText` lowercases, normalizes Arabic/Persian variants
    (ی/ي, ک/ك, ه/ة, آ/أ/إ), treats ZWNJ as a space and collapses whitespace,
    which makes Persian display-name filtering reliable.
- **Ranking** (`filterMentionCandidates`): exact username, exact display name,
  username prefix, display-name prefix, display-name word prefix, substring
  matches; ties prefer online users and alphabetical order. Bots, banned/kicked
  users, the local user, and ids outside the authorized set are excluded.
- **Insertion** (`applyMention`): replaces the active `@query` range with
  `<@user-id> ` and returns the new caret position. Editing an existing message
  converts structured tokens back to editable `@username` text
  (`toEditableMentionText`) while leaving the stored message untouched until the
  user saves.

## 2. Server-authorized autocomplete candidates

`hello` now carries `mentionable`:

```json
"mentionable": {
  "general": ["<user-id>", "..."],
  "media": ["<user-id>", "..."]
}
```

- Built per connection in `src-tauri/src/server/ws.rs` from the session user.
- One entry per visible **text** channel. The list is populated only when the
  viewer has `send_messages` in that channel; otherwise the array is empty.
- Each entry lists active, non-bot users that pass the server's
  `view_channel` check for that channel. A user who cannot see a private channel
  is never suggested inside it, and the viewer's channel list itself never
  includes private channels they cannot see.
- The client (`Composer.tsx` via the store's `mentionable` map) uses the
  channel's list when the key exists. An **absent** key (older server) falls
  back to the full user directory; an **empty array** means nobody is
  mentionable in that channel. The composer also requires `send_messages` and
  hides the menu for slash (`/`) Music commands.

## 3. Autocomplete UI

`src/components/Composer.tsx`:

- Opens above the composer as `role="listbox"` (`.mention-menu`,
  `aria-label` from `mention.menuLabel`), with `role="option"` rows showing the
  avatar, display name (`dir="auto"`), LTR `@username`, and the user's role
  badge when the server supplies `role_name`/`role_color`.
- Keyboard: `ArrowDown`/`ArrowUp` wrap the active option; `Enter` or `Tab`
  inserts the highlighted member; `Escape` closes the menu without changing the
  draft; mouse click and hover selection work.
- The textarea is a `combobox` with `aria-expanded`, `aria-controls` and
  `aria-activedescendant` pointing at the active option.
- IME safety: while `compositionstart` is active, or when
  `nativeEvent.isComposing` / `keyCode === 229` is set, query updates and
  mention navigation/insertion are suppressed so Persian/other IME input is not
  hijacked. After `compositionend` the query is recomputed from the caret.
- Typing in the composer starts the typing lease (see below) for ordinary
  drafts when the user may send; slash commands and clearing the draft stop it.

## 4. Safe rendering and mention surfaces

`src/components/MentionText.tsx` renders pure React nodes — there is no
`dangerouslySetInnerHTML` anywhere in the mention path.

- `<@user-id>` resolves through the live `users` directory from `hello` /
  presence updates, so renames display the **current** display name
  (`@Display Name`). A deleted or unknown id renders a neutral localized
  `.mention-unknown` chip (`@Unknown user`) with the explanatory tooltip
  `mention.unknownTooltip`; the raw id stays in `data-mention-id`.
- Matching legacy `@username` tokens render as chips using the member's current
  display name; non-matching text, HTML-like markup and script text are shown
  literally as text.
- Clicking a known chip opens a lightweight user-details dialog
  (`mention-user-card`) with avatar, display name, username, role badge and
  online/offline status, built only from existing user data. No new endpoint.
- Surfaces using `MentionText`:
  - message text in `MessageItem.tsx` (interactive chips);
  - reply preview in the composer (`interactive={false}` because it is nested
    inside a non-button banner);
  - edit-mode banner (non-interactive);
  - search results in `SearchPanel.tsx`, including `<mark class="mention-search-hit">`
    highlighting of the query terms in plain-text segments (safe React `<mark>`,
    regex-escaped);
  - Inbox mention previews in `InboxModal.tsx`.
- Mention chips use logical/inline-start styling and `dir="auto"` so they lay
  out correctly in both LTR (English) and RTL (Persian).
- Existing mention delivery is unchanged: the server resolves `<@user-id>` and
  legacy `@username` into `message_mentions`, emits `unread.update` and
  `mention` events, and powers the existing Inbox badges and jump-to-message
  highlight. Self-mentions and bots never notify.

## 5. Typing indicators — protocol and server state

Implementation: `src-tauri/src/server/typing.rs`, handlers in `ws.rs`, cleanup
in `mod.rs`, client controller in `src/lib/typing.ts`, UI in
`src/components/TypingIndicator.tsx`.

### Client → server (authenticated WebSocket)

| Type | Payload | Notes |
| --- | --- | --- |
| `typing.start` | `{ "type": "typing.start", "channel_id": "<id>" }` | Refresh of an active lease; any client-supplied user identity is ignored. |
| `typing.stop` | `{ "type": "typing.stop", "channel_id": "<id>" }` | Removes the user's typing entries from every channel. |

### Server → client

```json
{ "type": "typing.update", "channel_id": "<id>", "users": [UserBrief, "..."] }
```

- Sent only through `broadcast_to_channel_viewers(channel_id, ...)`, i.e. to
  connected users with `view_channel` on that channel. Users who cannot see a
  channel receive neither its typing events nor its channel list entry.
- Users are sorted by display name (lowercase) then id for stable text.

### Rules

- **In-memory only:** `TypingState` is a `HashMap<channel_id, HashMap<user_id, TypingEntry>>`
  behind a mutex. Nothing is written to SQLite, the audit log, messages, or
  any draft store.
- **Authorization:** the channel must exist and be `kind == "text"`; the
  session user must pass `view_channel` and `send_messages`. Invalid,
  unauthorized, non-text, or oversized channel ids are silently dropped.
- **Identity:** derived exclusively from the authenticated `UserRow` of the
  socket; no name/id fields from the frame are read.
- **Rate limit:** per-connection `MsgBucket`, 20 typing frames (`start` + `stop`
  combined) per fixed 10-second window; excess frames are dropped.
- **Lease/refresh:** TTL is 5 seconds (`TYPING_TTL`). A `typing.start` updates
  `last_seen`; the updated list is re-broadcast at most once every 1.8 seconds
  (`TYPING_REFRESH`) per user, while the first start in a channel and a
  channel move broadcast immediately. Starting in a different channel removes
  the user's entries from all other channels first.
- **Expiry:** a background reaper ticks every second, removes entries whose
  `last_seen` is older than 5 seconds, and broadcasts the updated (possibly
  empty) list.
- **Cleanup:** when a user's last WebSocket disconnects,
  `cleanup_connection` calls `typing_stop`, removing and broadcasting all their
  typing entries. `typing.stop` does the same immediately.

## 6. Typing indicators — client behavior and UI

`TypingController` (`src/lib/typing.ts`):

- First `typing.start` is sent immediately; while input continues, refreshes
  are sent at most once per `refreshMs` (default 2 s) and the scheduled timer is
  never postponed by keystrokes, so continuous typing still refreshes before
  the server's 5 s lease expires.
- Input silence for `ttlMs` (default 5 s) makes the controller send
  `typing.stop` on the next timer tick instead of refreshing, even if the
  composer keeps focus.
- `stop()` sends `typing.stop` once if a lease is active (send, clear draft,
  blur, channel switch, unmount); `reset()` drops local state silently on
  `hello`/disconnect/teardown.
- The store (`sendTyping` / `stopTyping`) only sends while the connection is
  online and guards against duplicate/self/bot users on receive
  (`visibleTypingUsers`, cap 8).
- `typing.update` is stored per channel in ephemeral store state `typing`
  (never persisted). Switching channels drops the indicator for the channel
  being left; a local 5.6 s safety timer clears an indicator if a server expiry
  frame is ever missed. `hello` resets all typing state.
- `TypingIndicator` sits above the composer with a fixed reserved height (no
  layout jump), `role="status"`, `aria-live="polite"`, and localized text:
  - one user: `{name} is typing...`
  - two users: `{first} and {second} are typing...`
  - three or more: `{count} people are typing...` (count formatted with the
    active locale's digits, e.g. `۳` in Persian)
  - names use the current display name with a username fallback; the local
    user and Music Bot are never shown.

## 7. Tests

- `node e2e/social.unit.mjs` — mentions **97/97**, typing **80/80**, sound
  **141/141**, i18n **105/105** checks passed (run 2026-12-22).
- `npm run test:server` — **14 passed, 0 failed**, including
  `typing_indicators_permissions_expiry_and_rate_limit` (permissions,
  non-text rejection, channel-scoped broadcast, rate limit, expiry, disconnect
  cleanup) and `voice_activity_events_scoping_reconnect_and_disconnect`.
- `node e2e/social.e2e.mjs` — **10/10 steps passed** against the built host
  frontend, the real debug server and Chromium: mention autocomplete
  (listbox, keyboard wrap, Escape, Tab/Enter/mouse insertion, Persian filter,
  email safety), rendering (current display names, legacy mentions, unknown id
  fallback, HTML safety, user card), reply preview and search highlight, Inbox
  mention preview/jump, permission-scoped candidates (`vip` hidden from Bob),
  channel-scoped typing, 1/2/3+ users in English and Persian, self exclusion,
  send-stop, server lease expiry, and Persian RTL layout.

## 8. Known limitations

- Mention autocomplete intentionally searches only the users present in the
  connection's directory snapshot (`hello.users` + live updates); it does not
  paginate a large directory.
- `hello.mentionable` is computed at `hello` time; channel permission changes
  are reflected after the next `hello` (reconnect/reload) or when the client
  receives updated channel data. The server remains authoritative for actual
  mention resolution and notifications.
- Typing indicators are presence-only: they are not persisted, not replayed
  after reconnects, and not available to offline users by design.
- The typing rate limit is a fixed 10-second window per connection; scripted
  tests that rapidly fill/clear the composer many times in a few seconds can
  exhaust it (the browser E2E waits for the window to reset before its typing
  scenario).
