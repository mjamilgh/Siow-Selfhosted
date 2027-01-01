# GIF Messaging

This guide covers Siow's GIF Center: sending uploaded GIFs, configuring the optional
online provider (Giphy or Tenor), searching/trending, previewing and sending online
results, how GIF messages render (large-file gating, lightbox, reduced motion), the
server-side security rules and limits, and troubleshooting.

Related: [`docs/CUSTOM_EMOJIS.md`](CUSTOM_EMOJIS.md).

---

## 1. Overview

- **GIFs are ordinary attachments.** A GIF message is a normal message whose
  `attachment_ids` references a stored `attachments` row (`mime = image/gif`) and
  whose content is empty (or normal text). There is no base64-in-message path, no
  external signed URL stored in message content and no second storage system.
- **Two ways to get a GIF:**
  1. **Upload** a `.gif` from the device — works on every server, with or without an
     online provider.
  2. **Online search/trending** — optional; requires the host to configure a Giphy
     or Tenor API key. Selected results are downloaded server-side and ingested
     into the normal attachment store before sending.
- GIFs flow through the existing attachment upload, message send, WebSocket,
  history, reply, search, unread and storage/reporting pipelines.

## 2. For members: using the GIF Center

Open the **Emoji & GIF Center** from the smiley button beside the composer and
choose the **GIFs** tab (`GIF Center` is also its accessible name). The composer's
separate **GIF** button opens the picker directly on this tab.

### Online mode (provider configured)

- Opening the tab loads **Trending** automatically.
- Type in **Search GIFs...** to search; results update after a short debounce, and
  pressing `Enter` searches immediately. Clearing the search returns to Trending.
- While loading, a spinner with **Loading trending GIFs...** / **Searching GIFs...**
  is shown. An empty result shows **No GIFs found. Try a different search or upload
  your own GIF.** Errors show a localized message and a **Try again** button
  (rate limit, invalid response, provider unavailable, too large, network).
- When you have sent GIFs before, a **Recently used GIFs** row appears above
  Trending/Search results. Online recents can be re-opened and re-sent; uploaded
  recents show the stored attachment preview (already-uploaded files are not
  uploaded a second time — the preview states that the uploaded GIF was already
  sent and offers to go back).
- Click a tile to open the in-picker **GIF preview**: animation, title, provider,
  dimensions, and a note that nothing is posted until you press **Send GIF**.
  **Back** returns to the grid without sending.
- Pressing **Send GIF** on an online result asks the server to ingest that exact
  provider GIF. The server downloads and validates it, stores it as an attachment
  owned by you, and the client immediately posts a new message containing that
  attachment (empty text unless you had draft text — text is preserved in the
  composer only if you are not sending immediately; the picker flow posts the
  GIF right away and closes the picker).
- **Large online results** (width × height > 500,000 px or either side > 640 px)
  require a second **Confirm and send** click with a size/dimension warning before
  the server download is started.

### Upload mode

- **Upload GIF** opens a file chooser accepting `image/gif,.gif`; alternatively
  drag & drop a GIF file onto the picker (a **Drop a GIF to preview it** overlay
  appears) to open the upload preview. Non-GIF files picked through the chooser are
  rejected immediately with a localized **Choose a GIF file (.gif)** message.
- The upload preview shows the local animation, filename, **Uploaded GIF** label,
  file size and dimensions. **Send GIF** uploads the file to the existing
  attachment endpoint with a progress state (**Uploading...**), then posts it as a
  message.
- Uploaded GIFs larger than **1.5 MB** require a second **Confirm and send** click
  with a size warning.
- The composer also supports the existing attach button, chat drag & drop (dropping
  files on the chat area attaches them) and clipboard paste into the composer.
  Pasting a file/image while the composer is focused attaches it; a pending GIF
  attachment larger than 1.5 MB shows a **Send this large GIF?** banner with
  **Cancel** / **Send** before the message is sent. Cancel keeps your draft and
  attachment untouched.
- GIF uploads follow the server's normal attachment rules (upload permission,
  per-user upload rate limit, configured maximum upload size and the GIF-specific
  15 MB structural limit). GIFs are still subject to the channel's send
  permission when posted.

### Sending with draft text / replies

- The picker's **Send GIF** posts the GIF immediately as its own message (normal
  channel send permission and 10-attachment/message limits apply). To send a GIF
  together with typed text, reply context or extra attachments, use the composer's
  existing attach/paste/drag-drop flow and then press Enter/Send.
- Replies work as for any attachment: the reply preview renders a GIF thumbnail
  (or a static placeholder under reduced motion) with the label **GIF attachment**.

### Unavailable / upload-only mode

When no online provider is configured, the GIF tab shows **Online GIFs are not
available** with an explanation that no online provider is configured and uploaded
GIFs still work. The **Upload GIF** button, drag & drop, recents and the
**Recently used GIFs** section remain usable. The API returns
`configured: false` for search and `503` for ingest.

## 3. How GIF messages render

- **Normal messages:** GIF attachments render inline as animated images (`<img>`
  with `image/gif`), with the file name, size and a button to open the full-size
  **lightbox**. The lightbox can be closed with `Escape` or the close button.
- **Large GIFs (> 1.5 MB):** in message history a large GIF starts **gated** — a
  static placeholder panel shows `GIF`, the file size and **Large GIF — tap to
  load animation**. Clicking **Show animation** loads and plays the animation for
  that render. Other members/loads make their own choice; no global setting is
  changed.
- **Reduced motion:** when the operating system requests reduced motion
  (`prefers-reduced-motion: reduce`) **or** the user enables **Settings → General →
  Reduce motion and show static GIF previews**, every GIF attachment starts gated
  with the static **Static preview (reduced motion)** placeholder until the user
  explicitly presses **Show animation**; GIF tiles/previews in the picker show
  static placeholders as well (with **Show animation** / **Show animations** to
  override for the current picker session). An explicit play click always
  overrides the gate for that item.
- **Reply previews / edit banners:** show a static **GIF attachment** label or
  thumbnail; they never auto-download the full animation as a preview.
- **Lightbox:** a played/un-gated GIF image is clickable and opens the existing
  full-size lightbox (download button included); `Escape` or clicking the backdrop
  closes it. Gated GIFs show the static panel and play button first, so the
  animation is not loaded until the user chooses to play it.
- **Message deletion:** deleting a message keeps the existing attachment record
  behavior (the attachment becomes unlinked/orphaned for storage cleanup, exactly
  as other attachments do); the storage dashboard accounts bytes accurately and
  the file is never double-counted.

## 4. For hosts: configuring the online provider

Online search is **off by default**. The server always supports uploaded GIFs
without any configuration.

1. Open **Host Dashboard** (server icon in the sidebar header/user bar, Host
   edition only).
2. In the server configuration section find **Online GIF provider** and choose
   **Giphy** or **Tenor** (or **Disabled (uploaded GIFs only)**).
3. Enter the **GIF provider API key** — a server-side credential (input is
   password-style so it is not displayed on screen). Obtain a key from the
   provider's official developer portal:
   - Giphy: `https://developers.giphy.com/`
   - Tenor: `https://developers.google.com/tenor`
4. Save the configuration. The host UI validates:
   - provider must be empty, `giphy` or `tenor` (case-insensitive; stored lower-case)
   - key must be empty or 1–200 characters using letters, digits, `-`, `_`, `.`
   - provider and key must be set **together**, or both left empty to disable
5. **Restart the server**: the setting takes effect the next time the server
   starts, so connected clients update their status on the next connection
   (`hello.gif` has `{ configured, provider }`; no key).

Where the values live: the provider name and key are saved in the host
configuration (`gif_provider`, `gif_api_key`) and passed to the server process as
`GifOptions`. The key is only read by server-side provider requests. It never
appears in the WebSocket `hello`, picker state, UI text, error messages, audit
logs or server logs. The host dashboard password field intentionally does not
echo an already-saved key back to the browser; the Host Dashboard is a local
trusted-host screen in Siow Host.

### Testing a provider locally (no external network)

The Rust test suite (`src-tauri/tests/emoji_gif_test.rs`) runs a loopback mock
provider that speaks both the Giphy and Tenor response shapes. A test-only
`base_url` + `allow_private_network` override exists in `GifOptions` solely for
that purpose; production host configuration never sets those fields and the
production base URLs are fixed HTTPS endpoints. To run the same flow in a test
harness, configure `GifOptions` with the mock loopback base URL (see
`spawn_mock_provider` in that test file); no user-supplied URLs can reach the
override through the host API.

## 5. Provider integration details

The server constructs provider requests itself; users never supply URLs.

| | Giphy | Tenor |
| --- | --- | --- |
| Base API | `https://api.giphy.com/v1/gifs` | `https://tenor.googleapis.com/v2` |
| Trending (empty query) | `GET /trending` | `GET /featured` |
| Search | `GET /search?q=...&lang=en` | `GET /search?q=...` |
| Common params | `api_key`, `limit=24`, `rating=pg-13` | `key`, `limit=24`, `media_filter=tinygif,gif`, `contentfilter=high` |
| Result selection | `images.fixed_width` → `downsized` → `original`; width/height 1–4096 | `media_formats.tinygif` → `gif` → `nanogif`; dims 1–4096 |
| Metadata endpoint for ingest | `GET /gifs/{id}?api_key=...` | `GET /posts?key=...&ids={id}&media_filter=gif` |
| Media URL host allowlist (HTTPS only, default port) | `giphy.com`, `*.giphy.com` | `tenor.com`, `*.tenor.com` |
| Returned provider field | `giphy` | `tenor` |

- Search queries are cleaned of control characters and capped at 80 characters;
  at most 24 results are returned.
- The provider item ID must match `[A-Za-z0-9_-]{1,64}`; result titles are trimmed
  and capped at 120 characters.
- Before ingest, the provider's metadata response is re-checked: the returned ID
  must equal the requested ID exactly, and the media URL must again pass the
  allowlist. This blocks a compromised/malformed provider response from turning
  ingest into a request for an arbitrary URL.

## 6. HTTP API and WebSocket

All routes require normal user authentication.

### `GET /api/gifs/search?q=...`

- Requires an authenticated user. Rate limit: **30 requests / 60 s per user**.
- Empty `q` → trending/featured. Non-empty `q` → search.
- Returns:
  ```json
  {
    "configured": true,
    "provider": "giphy",
    "results": [
      {
        "id": "abc123",
        "title": "Happy dance",
        "preview_url": "https://media.giphy.com/media/.../giphy.gif",
        "width": 480,
        "height": 270,
        "provider": "giphy"
      }
    ]
  }
  ```
- When no provider is configured, returns `200` with
  `{ "configured": false, "provider": null, "results": [] }` (no external call).

### `POST /api/gifs/ingest` — body `{ "id": "<provider id>" }`

- Requires an authenticated user who has send permission in **at least one text
  channel** (Owner always passes; otherwise `403`).
- Rate limit: **20 requests / 60 s per user**.
- If no provider is configured → `503` with a message saying online GIFs are not
  configured and uploaded GIFs still work.
- Invalid ID → `400` before any provider request.
- Provider failure/invalid response → `502` with a generic message; provider rate
  limit → `429`; too large → `413`; unsafe media URL → `400`.
- On success: downloads the selected GIF bounded by
  `min(15 MiB, server max upload bytes)`, runs the full GIF validation, stores it
  as a generated `files_dir` file, creates an `attachments` row owned by the
  caller with `mime = image/gif`, original filename `<id>.gif`, and returns the
  standard `AttachmentDto`. If the DB insert fails, the stored file is removed.

### Existing endpoints reused

- `POST /api/files` — normal attachment upload; GIF bytes are structurally
  validated and the stored MIME is forced to `image/gif` when the bytes are a
  valid GIF, regardless of a misleading extension/MIME.
- `POST /api/channels/{id}/messages` — `content`, `client_id`, `attachment_ids`,
  `reply_to_id` (unchanged).
- `GET /api/files/{id}` / attachment downloads, storage report
  (`GET /api/storage`) and orphan cleanup — unchanged, with GIF attachments
  counted as ordinary attachments.

### WebSocket hello

`hello.gif` = `{ "configured": boolean, "provider": "giphy" | "tenor" | null }`.
No API key is ever sent. Changing the provider requires a server restart, so
there is no live GIF-config broadcast.

## 7. Validation, limits and security

GIF validation is implemented in `src-tauri/src/server/media.rs` and does not
trust client filenames or MIME types.

| Rule | Limit |
| --- | --- |
| File size | 15 MiB (15,728,640 bytes) |
| Format | Valid GIF87a or GIF89a only (magic bytes + full container walk) |
| Max dimensions | 1280 px per side |
| Max frames | 600 |
| Max decoded pixels | 40,000,000 (width × height × frames) |
| Max animation duration | 60 seconds (sum of frame delays) |
| Structural checks | Header/color table bounds, every image descriptor and LZW sub-block walked with bounds, extension blocks bounded, requires a proper GIF trailer (rejects truncated/corrupt files) |

- **Magic bytes win:** a file named `.gif` or sent as `image/gif` that is not a
  real GIF is rejected (`400` for uploads, `413` when the claimed GIF is larger
  than the limit). Conversely, a valid GIF uploaded with another filename gets its
  stored MIME corrected to `image/gif`.
- **Decompression-bomb protection:** dimensions × frame count and summed frame
  durations are checked before storage; no decoding/unbounded allocation occurs.
- **Provider SSRF protections:**
  - fixed provider API base URLs (production);
  - redirects are **disabled** (`reqwest::redirect::Policy::none()`);
  - HTTP client timeout 8 s, connect timeout 4 s;
  - provider JSON responses bounded to 512 KiB; GIF downloads bounded by the
    size limit with a streaming byte counter (not just `Content-Length`);
  - media/preview URLs must be HTTPS on an allowlisted provider host with no
    embedded credentials (`user:pass@`) and no explicit port; hostname suffix
    matching requires `.giphy.com`/`.tenor.com` so `media.giphy.com.evil.example`
    is rejected;
  - the URL is validated twice — after parsing search/detail metadata and again
    immediately before the download;
  - only the explicitly selected provider ID is fetched during ingest; the
    browser never supplies a media URL to the server.
- **Credential protections:** the API key lives only in server-side options. It
  is not included in API responses, WS payloads, error strings or logs. Provider
  errors are mapped to fixed generic messages. The E2E test asserts that the mock
  provider's key never appears in browser-visible responses or WS frames.
- **Rate limits:** search 30/min/user, ingest 20/min/user, server-side per-user.
  Provider HTTP 429 is surfaced as a friendly rate-limit error.
- **Permissions:** searching a configured provider requires only a signed-in
  user; ingest requires send permission in at least one text channel; posting the
  resulting attachment is separately checked by the normal channel send
  permission. Uploads use the existing upload permission and upload rate limit.

## 8. Storage and accounting

- Online results are not hotlinked in messages: the selected GIF is copied into
  `files_dir` as `<uuid>.gif` and recorded in `attachments` (owner = ingesting
  user, message_id set when posted).
- The existing storage dashboard (`/api/storage`) lists GIF attachments like any
  other attachment, aggregates per-user usage, and counts their bytes exactly.
  Deleting a message leaves the attachment row for explicit cleanup, matching the
  existing attachment lifecycle; orphan detection only inspects the `files_dir`
  against `attachments` + `custom_emojis` known names.
- Provider preview URLs are only loaded by members' browsers for thumbnails and
  the picker preview; they are never stored as message content.

## 9. Backward compatibility and migration

- **No schema change is needed for GIFs** — they use the existing `attachments`
  and `messages` tables. (The custom emoji feature adds schema v5's
  `custom_emojis` table; see [`CUSTOM_EMOJIS.md`](CUSTOM_EMOJIS.md).)
- Existing non-GIF uploads are unaffected: `validate_gif_bytes` returns `None`
  for non-GIF content that does not claim to be a GIF, and non-GIF files larger
  than 15 MiB keep working up to the configured attachment limit. A non-GIF file
  merely beginning with `GIF` bytes is still rejected as an invalid GIF.
- Existing servers with no `gif_provider`/`gif_api_key` start in upload-only mode
  with no provider network calls.
- Older clients ignore the new `hello.gif` field; messages remain ordinary
  attachment messages that render through the standard attachment UI.

## 10. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| "Online GIFs are not available" | No provider configured. Host: set provider + API key in Host Dashboard and restart the server. Uploaded GIFs still work. |
| "Too many GIF requests" | Per-user rate limit hit (30 searches/min or 20 sends/min) or provider returned 429. Wait a minute and retry. |
| "The GIF provider is currently unavailable" | Provider outage, timeout, 429/5xx, or wrong key. Check the key in Host Dashboard and provider status. |
| "The GIF provider returned an invalid response" | Provider returned malformed/oversized JSON, an unexpected ID, or a media URL that failed the allowlist. Retry, or use uploaded GIFs. |
| "This GIF exceeds the server's size limit (15 MB)" | The selected/downloaded GIF is larger than 15 MiB or the server's configured max upload size, whichever is smaller. |
| "This file is not a valid GIF or is damaged" | Failed magic-byte/structure validation (fake `.gif`, truncated/corrupt file, >1280 px side, >600 frames, >40M pixels or >60 s). |
| Upload rejected with "file is not a valid GIF" even though it plays elsewhere | The file exceeds a structural limit or uses a broken/truncated container; re-export/compress it within the limits. |
| "you do not have permission to upload files in any channel" when ingesting an online GIF | Your account has no text-channel send permission. Ask an administrator for access. |
| GIFs are static placeholders | Reduced motion is active from the OS or Settings → General → Reduce motion and show static GIF previews, or the GIF is >1.5 MB. Press the play button on the GIF (or Show animation in the picker) to play it. |
| The online GIF tab works for members but not after changing provider | Provider settings take effect on the next server restart. |
