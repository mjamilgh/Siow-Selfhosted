# Custom Server Emojis

This guide covers the server-wide custom emoji library: how the Owner or an
authorized administrator uploads and manages emojis, how members use them in
messages and reactions, the exact limits and security rules, and troubleshooting.

Related: [`docs/GIF_MESSAGING.md`](GIF_MESSAGING.md).

---

## 1. How it works

- Every custom emoji belongs to the server and is available to every authorized
  member in the Emoji & GIF Center and through `:shortcode:` text.
- Each emoji has an immutable UUID `id`, a display `name`, a unique `shortcode`,
  and one stored image file. The file lives in Siow's normal `files_dir` with a
  generated internal name; only metadata and the generated filename are kept in
  the SQLite `custom_emojis` table.
- Messages store stable references (`<ce:ID>`), not the display name. Renaming an
  emoji or its shortcode does not rewrite history; existing messages and reactions
  keep working. The server converts enabled `:shortcode:` tokens to `<ce:ID>` when
  a message is sent or edited; the client does the same before sending. Unknown
  shortcodes remain literal text.
- The rendered message shows the emoji image (not the shortcode or ID). Reactions
  with custom emojis use the stable key `ce:<ID>` in the existing reaction table.

## 2. Permissions

| Who | Can use in messages/reactions | Can open Admin → Emojis / manage |
| --- | --- | --- |
| Owner | Yes | Yes (always) |
| Administrator / custom role | Yes | Only if the role grants the global permission `manage_emojis` |
| Member | Yes (enabled emojis only) | No |

- `manage_emojis` is a normal global permission in the existing role/permission
  system (`src-tauri/src/server/permissions.rs`, `src/lib/permissions.ts`). It can
  be combined with other permissions on system or custom roles. The Owner has full
  authority regardless of role rows.
- The Admin **Emojis** tab is only shown/usable when the signed-in user has
  `manage_emojis`; every mutation is re-checked on the server, so calling the API
  directly without the permission returns `403`.
- Using an emoji in a message follows the existing message-send rules; reacting
  follows the existing reaction rules.

## 3. Owner / administrator guide

Open the server sidebar's **Server administration** button (shield icon, shown to
the Owner and to staff with any admin tab), then choose the **Emojis** tab. In
Persian the tab is **ایموجی‌ها** under **مدیریت سرور**.

### Upload an emoji

1. In **Upload emoji**, choose a PNG, WebP or animated GIF file (SVG is rejected).
2. Enter a **Name** (for example `Siow Heart`) and a **Shortcode** (for example
   `siow_heart`). The form suggests a valid shortcode from the name; the leading
   `:` is added automatically in display.
3. A preview of the chosen file is shown before uploading.
4. Press **Upload emoji**. The button shows progress, the library refreshes, and
   every connected client receives the new emoji immediately without a reload.

Client-side checks mirror the server rules for fast feedback, but the server is
authoritative and re-validates bytes, format, dimensions and duplicates.

### Library management

Each row in **Server emoji library** shows:

- the image, display name and `:shortcode:`
- badges: **Enabled** / **Disabled** and **Animated** / **Static**
- dimensions, file size, creator name and upload date
- usage: number of message references and reaction uses (shown when practical)

Available actions per emoji:

- **Rename** — edits the display name and/or shortcode in place. The emoji `id`
  and image stay the same; the old shortcode stops resolving for new messages and
  the new one starts resolving immediately.
- **Disable** / **Enable** — a disabled emoji is hidden from pickers, member lists
  and the reaction picker, and new `:shortcode:`/`<ce:ID>` references or reactions
  with it are rejected. Existing messages and reactions keep rendering it, so
  history is preserved. Re-enabling restores it everywhere.
- **Delete** — asks for confirmation, deletes the database row and removes the
  stored image file. Deleted emojis disappear from pickers and cannot be used in
  new messages or reactions; historical messages show a localized "Emoji
  unavailable" fallback token and old reaction chips show a `?` placeholder.
- **Refresh** — reloads the list from the server.

Successful actions show a toast; validation, permission and rate-limit errors are
shown inline in the user's language. Rate-limit errors include the server's
retry countdown.

## 4. Member guide

### Picker

Beside the message composer, press the **Emoji & GIF Center** button (smiley icon;
tooltip/aria-label `emoji.openPicker`). The popup has three tabs:

1. **Emoji** — Unicode emojis with search, category rail (Recent, Smileys, People,
   Animals & Nature, Food & Drink, Activities, Travel & Places, Objects, Symbols,
   Flags), skin-tone selector (default + 5 tones), **Recently used** and
   **Frequently used** sections.
2. **Server Emojis** — searchable server library; shows a **Recently used**
   section above **All server emojis** (or **Search results** while searching),
   with an empty-state hint when the server has no custom emojis yet.
3. **GIFs** — see [`GIF_MESSAGING.md`](GIF_MESSAGING.md).

Selecting a Unicode or server emoji inserts it at the current caret position in
the composer without destroying existing text, mentions or reply/edit drafts. A
custom emoji is inserted as its `:shortcode:` (which becomes the stable `<ce:ID>`
on send); multi-codepoint Unicode emojis (ZWJ sequences, skin-tone variants,
variation selectors) are treated atomically.

### Keyboard and accessibility

- `Escape` closes the picker (or clears search first when focused).
- `ArrowDown` from the search field moves focus into the emoji grid.
- In the grid, arrow keys move by row/column (respecting RTL), `Home`/`End` jump
  to the first/last emoji, `Enter`/`Space` insert.
- Tabs use proper `tablist`/`tab`/`tabpanel` roles; buttons carry localized
  `aria-label`/`title`; the popup is a labelled dialog.
- The UI follows the app language (`فارسی` RTL or English LTR), including
  placeholders, category names, badges, empty/loading/error states and toasts.

### Typing shortcodes

Members can also type `:siow_heart:` directly in the composer. On send/edit, any
enabled server emoji shortcode is converted to its stable `<ce:ID>` reference;
disabled or unknown shortcodes stay as literal text. In message history, replies,
reply previews and edit banners the token renders as the emoji image.

When editing a message that contains a custom emoji, the composer shows the
human-readable `:shortcode:` form for the current library; saving converts it
back to the stable id.

### Custom emoji reactions

- Hover a message and press the **Add reaction** button (smile-plus icon) in the
  message action toolbar. The reaction menu shows a row of quick Unicode emojis
  followed by every enabled server custom emoji as an image button (its tooltip
  shows `:shortcode: — Name`). Selecting a custom emoji reacts with the stable key
  `ce:<ID>`.
- Reaction chips show the actual custom emoji image (Unicode reactions show their
  glyph), the count, and highlight the current user's own reaction.
- Clicking your own reaction removes it; clicking an existing reaction toggles
  yours on (adding it once). The same user cannot hold two identical reactions —
  the existing unique constraint `(message_id, user_id, emoji)` is unchanged and
  the server rejects duplicate/disabled/invalid keys.
- Each chip has a small **users** button that opens a popover listing everyone who
  reacted (avatar, display name, and a "You" marker for yourself). `Escape` closes
  the popover. Chips also carry the reacting users' display names in their
  tooltip/accessible label.
- Custom emojis in reactions keep working after the emoji is renamed or disabled.
  If the emoji is deleted, the chip remains with a missing placeholder (`?`) until
  removed by its reactors.

## 5. Supported formats and limits

| Rule | Custom emoji | (For comparison) GIF messages |
| --- | --- | --- |
| Accepted formats | PNG, static GIF, animated GIF, WebP | GIF (GIF87a/GIF89a) |
| Rejected | SVG, JPEG, BMP, HTML, any other type | non-GIF / fake GIF |
| Maximum file size | 512 KiB (524,288 bytes) | 15 MiB |
| Maximum dimensions | 256 × 256 px per side (rendered at emoji size) | 1280 px per side |
| Maximum frames | 120 | 600 |
| Maximum decoded pixels | 8,000,000 (width × height × frames) | 40,000,000 |
| Maximum animation duration | 10 seconds (frame delays summed) | 60 seconds |
| Name | 1–32 characters, no control chars or `< > : / \` | — |
| Shortcode | 2–32 chars, lowercase letters/digits/underscore, starts with a letter; unique (case-insensitive) | — |

Additional upload rules:

- Name, shortcode and SHA-256 image hash must all be unique; duplicates return
  `409` and leave no new file behind.
- Validation checks actual magic bytes and container structure, not the filename
  or client MIME type.
- Every file is stored under a generated UUID filename; client-supplied paths are
  never used.
- Custom emoji limits are conservative constants in
  `src-tauri/src/server/media.rs` (`MAX_EMOJI_*`); GIF limits are `MAX_GIF_*`.

## 6. HTTP API and realtime events

All routes require authentication (bearer token or the existing file query-token
form used by `<img>` elements).

| Method and path | Permission | Purpose |
| --- | --- | --- |
| `GET /api/emojis` | Any authenticated user | Returns enabled emojis; users with `manage_emojis` receive all emojis including disabled (with `enabled` flag). |
| `POST /api/emojis` | `manage_emojis` | Multipart upload: `file`, `name`, `shortcode`. Returns the created `EmojiDto`. |
| `PATCH /api/emojis/{id}` | `manage_emojis` | JSON body with any of `name`, `shortcode`, `enabled`. Returns the updated DTO. |
| `DELETE /api/emojis/{id}` | `manage_emojis` | Deletes metadata and the stored file. |
| `GET /api/emoji-files/{id}` | Any authenticated user | Serves the image bytes for enabled or disabled emojis with `Content-Type`, `Content-Disposition: inline`, `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, and private caching. |

`EmojiDto`: `id`, `name`, `shortcode`, `mime`, `size`, `width`, `height`,
`animated`, `enabled`, `created_by`, `created_by_name`, `created_at`,
`updated_at`, `url` (`/api/emoji-files/{id}`).

WebSocket:

- `hello.emojis` — full library snapshot (including disabled entries) sent to the
  connecting authenticated user, so history renders correctly after reconnect.
- `emoji.library.updated` — `{ "type": "emoji.library.updated", "emojis": [...] }`
  broadcast after every create/update/delete. It is a complete snapshot; clients
  replace their library state, so duplicate or out-of-order events are idempotent.
  Only authenticated WebSocket clients receive it.

Moderation: emoji create/update/delete actions are written to the existing
moderation audit log (`emoji.create`, `emoji.update`, `emoji.delete`).

## 7. Storage behavior

- Image bytes are written to `files_dir` as `<uuid>.<ext>`; a failed database
  insert removes the file again.
- Deleting an emoji removes its row and attempts to remove the generated file
  (path-sanitized, never accepts client paths).
- `Db::internal_names()` unions `attachments` and `custom_emojis`, so storage
  orphan detection never reports emoji files as orphans and orphan cleanup never
  deletes them. A real stray file is still detected/cleaned as before.
- The existing `/api/storage` report lists message attachments (including GIF
  messages) and does not have a separate row type for emojis; emoji files are
  protected "known" files rather than orphaned attachments.
- Historical messages never depend on the emoji row still existing: the stable
  `<ce:ID>` token stays in `messages.content`, and the client renders a fallback
  when the id is absent.

## 8. Migration and backward compatibility

- Schema version goes from 4 to 5 via an additive, idempotent migration executed
  inside the existing `BEGIN IMMEDIATE` transaction. It only creates the new
  `custom_emojis` table/index and updates `meta.schema_version`; existing tables,
  rows and media are untouched. Re-running the migration is safe.
- Existing plain-text `:word:` sequences that do not match an enabled server
  shortcode are left exactly as typed.
- Existing Unicode reactions and their unique constraint are unchanged; custom
  reactions live in the same table using `ce:<id>` strings.
- There is no built-in export for custom emojis. They are covered by the normal
  manual backup: with the server stopped, copy the whole Host data folder — the
  SQLite database (`custom_emojis` is inside it) and the uploaded files folder
  together, so the rows and the image files stay consistent.

## 9. Security restrictions

- Server-side validation of magic bytes, container structure, dimensions, frames,
  duration, decoded pixel budget and file size; SVG is refused.
- No shell calls, no external image converters or FFmpeg required.
- Generated internal filenames only; path traversal is rejected.
- Per-user rate limits (per authenticated user id, never global): upload 60 /
  10 min, update 240 / 10 min, delete 120 / 10 min. Only committed changes consume
  budget: failed validation, permission errors, conflicts, missing targets,
  no-op/duplicate updates and accidental retries are refunded. When a limit is
  reached the server returns `429` with a `Retry-After` header and JSON
  `retry_after_secs` / `retry_at` fields so clients can show a countdown.
- Download responses use `nosniff`, a locked-down CSP sandbox header and inline
  disposition; disabled emojis remain downloadable only so existing history can
  render.
- All mutation endpoints check `manage_emojis` on the server, independent of UI.
- Emoji names/shortcodes are cleaned and length-limited; shortcode matching is
  case-insensitive and constrained to `[a-z][a-z0-9_]{1,31}`.

## 10. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| "You do not have permission to manage emojis" / Emojis tab missing | Your role lacks `manage_emojis`. The Owner must grant it in Server administration → Roles. |
| "This emoji image has already been uploaded" | The exact same bytes (SHA-256) already exist in the library. Upload a different image or rename/edit the existing emoji. |
| "This emoji shortcode is already taken" / "name already exists" | Names and shortcodes are unique case-insensitively. Pick another, or rename the existing emoji first. |
| "This file is not a valid PNG, WebP or GIF image, or exceeds the emoji limits" | Check the format (no SVG/JPEG), size ≤ 512 KiB, dimensions ≤ 256×256, frames ≤ 120 and duration ≤ 10 s. |
| "The image is larger than the 512 KB limit" | Compress or resize the file before uploading. |
| The emoji disappeared from the picker but old messages still show it | It was disabled. Disabled emojis are hidden from pickers and rejected for new uses, but history keeps rendering. Re-enable it to restore it. |
| Old messages show "Emoji unavailable" | The emoji was deleted. The historical message keeps its stable id; upload a new emoji if you want a replacement (ids are not reused). |
| Emoji image does not load | Ensure the client is authenticated and can reach the server; the image endpoint requires the same session token as the rest of the app. |
| "Too many emoji changes" | You hit the per-user rate limit (upload 60, update 240 or delete 120 committed changes per 10 minutes). The message shows the exact wait time from `Retry-After`; failed or duplicate attempts do not count. |
