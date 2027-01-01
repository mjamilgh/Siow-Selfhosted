# Siow — Client Guide (Windows)

This guide is for friends joining Siow with **Siow Client** (`Siow-Client-Setup-x64-<version>.exe`).
Siow Client contains only the client. Hosting, the Host Dashboard, server configuration, and
administration are not part of this product; the server is operated by someone running **Siow Host**
(see the [Host Guide](HOST_GUIDE.md)). Android users should read the [Android Guide](ANDROID_GUIDE.md).

Siow Client has **no hidden default server**. On first launch you enter the address of the server
you want to join. After that, the app connects only to the server you saved.

## 1. Install and connect

### Install

1. Download `Siow-Client-Setup-x64-<version>.exe` and `SHA256SUMS.txt`, verify the installer's
   SHA-256, and run it. It installs per-user to `%LOCALAPPDATA%\Siow Client` without administrator
   rights and creates a **Siow Client** Start Menu shortcut.
2. Open **Siow Client** from the Start Menu. The interface starts in Persian (right-to-left); use
   the language buttons at the top of the window to switch to English at any time.

### First launch — enter your server address

1. The **Welcome to Siow** screen shows a **Server address** field and a **Check server** button.
   Enter the HTTPS address your host gave you, for example:
   - `https://chat.example.com:8787` (internet domain)
   - `https://192.168.1.20:8787` or `siow.lan:8787` (same local network / LAN)
   - A scheme-less address like `chat.example.com:8787` is treated as `https://`.
   - Plain `http://` is accepted only for loopback (`127.0.0.1`, `localhost`, `::1`) local
     development/tests. Remote and LAN addresses must use `https://`.
2. Press **Check server**. Siow performs an HTTPS health check and validates the server certificate.
   - If it succeeds, the app shows a chip with the server name and member count (for example
     *Connected to Siow · 1/5*), displays the active server address, saves your choice, and shows
     the sign-in / invitation form.
   - If it fails, the form explains that the server could not be reached and reminds you to check
     the host, address/port, and certificate trust. Nothing is saved until a check succeeds. Siow
     never skips certificate validation.
3. **First time — register with an invitation code:** open **Register with invite**, enter the
   8-character single-use code (or invitation link) from the host, choose a display name, a username
   (3–24 characters: letters, digits, `.`, `_`, `-`), and a password (at least 8 characters), then
   click **Create account & connect**.
   - If the server has reached its member limit (5 accounts by default, set by the host), the
     register tab shows a notice.
   - An invitation made for a different server is rejected with a clear message.
4. **Returning user:** open **Sign in**, enter your username and password, and click **Sign in**.
   After a successful sign-in, your username and session token are saved on this computer.
5. **Next launches:** Siow connects automatically to your **saved server** and signs you in using
   the saved session. If the session expired or was revoked (for example after a long time away),
   the app shows the sign-in form for the same server with your username prefilled and *Your
   session has expired. Please sign in again.*

### Optional address prefill (never a hidden default)

A packager or administrator may supply a suggested address for a particular build:

- Build time: `VITE_SIOW_SERVER_URL` (see `.env.client.example`).
- Runtime prefill on a computer: environment variable `SIOW_CLIENT_ENDPOINT` or a single line in
  `%APPDATA%\com.siow.client\endpoint.txt` (for example `https://chat.example.com:8787`; a missing
  scheme means `https://`).
- Prefill precedence for the *suggestion* is runtime override, then build value. Invalid or
  plaintext remote values are ignored with a line in `client.log`.

A prefill is **only shown in the editable address form** with the note *This address was suggested
by this build. You can change it.* It is **not contacted on launch** and is **not saved** unless you
press **Check server** (or sign in to it). A saved user choice always takes precedence over any
prefill, and the prefill is never shown when a saved server exists. Public release installers are
built with no prefill.

### What happens when your saved server is unreachable

If the server is stopped, the network is down, or the certificate cannot be validated, Siow shows a
small **Can't connect right now** card with the saved server address:

- Siow keeps retrying automatically in the background with increasing delays and randomness and
  opens the sign-in screen (or restores your session) as soon as the server answers.
- **Retry** tries immediately.
- **Change server** disconnects, clears the saved server and session, and returns to the address
  form prefilled with the previous address for editing. Nothing is saved until you check a server
  again.
- Technical details are written only to the local `client.log` and never include passwords, session
  tokens, or certificate private keys.

### Changing or disconnecting from the server

- **Change server** is available on the sign-in screen, on the unreachable card, and in **Settings →
  General → Server address** while signed in. It logs you out on the server, removes the saved
  server and session from this computer, closes the Settings window, and opens the address form
  prefilled with your previous address. Enter a new address and press **Check server**.
- **Sign out** (sidebar user menu or **Settings → Sign out**) removes your saved session but **keeps
  your saved server** and shows its sign-in form. Use **Change server** if you actually want to
  switch servers or forget the server choice.
- The active server address is shown in **Settings → General → Server address** while you are
  signed in. Elsewhere in the main app the address is not displayed.

## 2. Connection security (HTTPS + WSS)

Everything Siow Client sends to the server — sign-in, session tokens, messages, file uploads and
downloads, heartbeat, and voice/screen-share signaling — travels over **HTTPS and WSS on one TCP
port** (default **8787**). WebRTC voice and screen media do not pass through the Siow server; they
are encrypted separately between participants (see below).

- **Certificate validation against Windows:** the app validates the server certificate against the
  Windows certificate trust store and checks that it matches the server address. A valid, in-date
  certificate from a trusted authority (for example Let's Encrypt for the host's domain) connects
  normally. A self-signed or private-CA certificate is **rejected** unless its issuing CA has been
  installed in Windows' trust store on this computer. An expired, not-yet-valid, or name-mismatched
  certificate is always rejected. For LAN servers the certificate must include that LAN IP or
  hostname in its SAN and be trusted on this computer.
- **No bypass:** there is no "continue anyway", "ignore certificate", or trust-on-first-use option.
  If validation fails you see the *Could not reach the server* message on the address form or the
  *Can't connect right now* card, and a diagnostic line is written to `client.log`. Ask the host to
  fix the certificate.
- **No plaintext, no downgrade:** remote servers must use `https://` / `wss://`. Plain `http://` /
  `ws://` is accepted **only** for loopback (`127.0.0.1`, `localhost`, `::1`) development and tests.
  Redirects are refused, and the app blocks any attempt to bounce an HTTPS request or upload down to
  plaintext HTTP. Saved endpoints from older versions that used remote `http://` are upgraded to
  `https://` on the same host when loaded and are never contacted in plaintext; saved servers are
  never rewritten to a different/default server.
- **Voice and screen media — DTLS-SRTP:** WebRTC audio and video are encrypted directly between
  participants with **DTLS-SRTP**. The server only relays call signaling and never receives media
  keys. The voice room shows a per-peer badge derived from the real
  `RTCPeerConnection.getStats()`:
  - **Media encrypted (DTLS-SRTP)** — the transport reports `dtlsState = connected` together with
    an active SRTP cipher (negotiated DTLS version/cipher and SRTP cipher are shown on hover).
  - **Verifying media encryption…** — the connection is still negotiating.
  - **Media encryption unverified** — stats do not prove an encrypted transport; treat the media as
    not verified.
  - **Media encryption status unavailable** — the browser did not return usable transport stats.
- **What is — and is not — end-to-end encrypted:**
  - **In transit to the server:** TLS protects messages, files, passwords, and session tokens
    against anyone on the network path. The host's server decrypts them: messages and files are
    stored on the host computer and are readable by the host. This is transport encryption, **not**
    end-to-end encryption for chat or files.
  - **Media:** DTLS-SRTP encrypts voice and screen-share media between participants, so the server
    does not see or decrypt the media itself.
  - **STUN / TURN:** public STUN servers only help find a direct network path. TURN relays (if you
    configure one) forward already-encrypted DTLS-SRTP packets and never see media keys or
    plaintext media. TURN control/login traffic uses `turn:` (plaintext) unless you configure a
    `turns:` (TLS) URL.
  - **On this computer:** `settings.json` (saved server, session, and preferences) and `client.log`
    are ordinary local files protected by your Windows account, not extra application-level
    encryption.

## 3. Using the server

- **Connection status & live ping:** at the bottom of the channel sidebar, directly above the voice
  and user controls, a pill shows the connection state and current latency, for example
  **Connected · 12 ms**. The value is a live round-trip measurement over the authenticated
  WebSocket heartbeat, updated about every 3 seconds:
  - **green** — below 100 ms
  - **yellow** — 100–200 ms
  - **red** — above 200 ms
  - **`-- ms`** (gray) — no measurement available yet, or the connection is down / reconnecting

  Hovering the pill explains that it is the connection round-trip (not voice-call media latency).
- **Automatic reconnection:** if the network drops or the host restarts the server, the app stays
  open and shows **Connection lost. Reconnecting...** with the attempt number and a **Reconnect now**
  button. The ping pill switches to `-- ms`. Siow reconnects automatically with increasing delays,
  restores presence, and messages you send while offline are delivered after reconnecting. If the
  server no longer accepts the saved session after repeated attempts, you are taken back to the
  sign-in screen for the same saved server.
- **Text channels** (e.g. `#general`): click a channel and type in the composer. Messages are
  delivered in real time and stored on the host. Unread channels show a badge; the sender sees
  pending → delivered states and can retry a failed message. HTML is rendered as plain text
  (XSS-safe); extremely long messages are rejected.
- **Attachments:** use the attach button or drag files onto the chat. You can send images, videos,
  and arbitrary files (up to 10 per message and the host's size limit, default 100 MB). Uploads show
  progress; images open in a lightbox, videos play in the app, files download byte-exact.
- **Voice:** open the voice channel (e.g. `Lounge`) and click **Join**. Your microphone is used only
  while you are in a voice room. Buttons: **Mute**, **Deafen**, **Share** (screen), **Leave**.
  Speaking is shown by a green ring around avatars; muted/deafened states are visible to everyone in
  the room. Each remote peer tile shows the DTLS-SRTP media encryption badge described in section 2.
- **Voice & Video quality** (**Settings → Voice & Network → Voice & Video**): choose how your own
  microphone and screen share are sent:
  - **Voice quality:** **Low bandwidth** (Opus 24 kbps, mono, DTX, FEC), **Balanced** (48 kbps,
    mono, FEC; default), or **High quality** (96 kbps, stereo, FEC). Changing during a call updates
    the bitrate immediately and renegotiates when supported; otherwise it applies next time.
  - **Screen share quality:** resolution **480p** / **720p** / **1080p** / **Source**, frame rate
    **15 / 30 / 60 FPS**, preset **Low** (0.8 Mbps) / **Balanced** (2.5 Mbps; default) / **High**
    (6 Mbps) / **Custom** (300–12000 kbps). Defaults: 720p, 30 FPS, Balanced. While sharing, click
    the quality pill to adjust live.
- **Screen sharing:** while in voice click **Share** and pick a screen/window. One person shares at
  a time; everybody in the room sees the stream panel.
- **Music (`Siow Music` bot, slash commands):** join a voice channel, then type slash commands in a
  text channel you can use — for example `/help`, `/search`, `/play`, `/radio`, `/queue`,
  `/nowplaying`, `/pause`, `/resume`, `/skip`, `/stop`, `/volume 80`, `/join`, `/leave`. The bot
  replies with persisted messages and streams Opus audio over a normal DTLS-SRTP WebRTC connection.
  `/play <query>` searches public-domain/Creative Commons catalogs; `/play <URL>` plays a direct
  HTTPS audio stream. See the [Host Guide](HOST_GUIDE.md#10-music-bot-siow-music) for the full
  command list and limits.
- **Voice & Network settings** (**Settings → Voice & Network**): choose microphone and speakers, test
  your microphone level, and configure STUN/TURN servers. Defaults use free public Google STUN
  servers. Direct peer-to-peer connections are tried first. TURN is optional and configured on each
  participant's device — if a relay is available to you, enter its URL (prefer `turns:` when
  available), username, and password. Changes apply the next time you join voice. Direct
  connections work on most home networks; restrictive networks may require a TURN relay that is
  separately deployed and reachable.
- **Settings → General:** interface language (Persian RTL default / English), account and connection
  status, **Server address** with a **Change server** button, data folder, and sign out (optionally
  **Sign out of this server?** confirms first).
- **Connection Intelligence:** **Settings → Connection Intelligence** shows active transports,
  fallback/recovery state, health metrics, and recent events; you can run a local ICE path probe and
  export a sanitized diagnostic report.

## 4. If you cannot connect

| Symptom | What to check |
| --- | --- |
| **Could not reach the server** after pressing **Check server** | Check the address and port, that the host started the server, and that this computer trusts the server's HTTPS certificate. Remote/LAN addresses must use `https://`. |
| **Can't connect right now** card on later launches | Siow keeps retrying automatically; press **Retry** to try immediately. If it persists, the server may be offline or its certificate changed; ask the host. Use **Change server** to switch to another server. |
| Cannot connect while the host says the server is running | Almost always a **certificate** problem: self-signed/untrusted, expired, not yet valid, or issued for a different address than you entered (including a LAN IP/hostname not present in the certificate SAN). Siow rejects it by design and has no bypass. Ask the host to check **Host Dashboard → HTTPS / WSS transport** and install a certificate matching the address you type. |
| Remote/LAN `http://` address rejected | Remote and LAN servers must use HTTPS/WSS. Enter the address with `https://` (a missing scheme becomes `https://`). Plain `http://` is only for localhost development and tests. |
| **Connection lost. Reconnecting...** banner | Usually a short network drop or a host restart. Wait for automatic reconnect (or press **Reconnect now**). Chat history stays visible; the ping pill shows `-- ms` until the connection returns. |
| Back at the sign-in screen with *Your session has expired* | Your saved session is no longer valid on the server. Sign in again for the same server. |
| Ping pill shows `-- ms` | No heartbeat response is available (connecting, reconnecting, or server busy). If it persists while connected, check your network. |
| "This server already has the maximum number of members" | The server reached its configured member limit (5 accounts by default). |
| Invitation code rejected | Codes are single-use and case-insensitive; ask the host for a new code. A link created for another server is rejected. |
| Voice connects but no audio / peer failed | Check Windows microphone permissions, select the right microphone/speakers in Settings, and consider a separately configured TURN relay if you are on restrictive networks (mobile hotspot, strict office Wi-Fi). |
| Voice badge shows **Verifying media encryption…** or **Media encryption unverified** | Wait a few seconds; if it stays unverified, leave and rejoin voice, and check that the network/TURN relay allows UDP (or TURN over TLS). Do not treat the call as verified until **Media encrypted (DTLS-SRTP)** appears. |
| Screen share button does nothing | Join the voice room first and ensure nobody else is currently sharing. |
| Typing `/…` + Enter does nothing | You need access to that channel and **Use music**; commands longer than 2200 characters are rejected. |
| Music command error / no audio | Join a voice channel first and check you are not deafened. Listeners separated from the host by NAT/firewall may need a reachable TURN relay to hear the bot. |

The host must keep the server running, reachable, and configured with **HTTPS certificates**
matching the address you enter. For firewalls, router port forwarding, CGNAT, and TURN, see the
[Network Guide](NETWORK_GUIDE.md). For Android-specific steps see the [Android Guide](ANDROID_GUIDE.md).

### Advanced / deployment notes (not needed for ordinary use)

- **Local diagnostics:** connection failures, certificate rejections, prefill issues, and automatic
  retry attempts are logged only to `%APPDATA%\com.siow.client\client.log`. They never contain
  passwords, session tokens, or certificate private keys.
- **Internal server prefill:** `SIOW_CLIENT_ENDPOINT` or `%APPDATA%\com.siow.client\endpoint.txt`
  (one line, `https://host[:port]` or just `host[:port]`). Remote `http://` values are rejected;
  plain `http://127.0.0.1:<port>` / `http://localhost:<port>` is accepted only for local
  development and automated tests. An invalid prefill is ignored with a line in `client.log`.
  Prefill is only an editable suggestion in the address form, as described in section 1.
- **Self-hosting a server:** install **Siow Host** on the computer that will run the server, complete
  first-run setup, and give friends the Host's `https://<your-domain-or-lan-address>` address with a
  certificate whose SAN matches it. See the [Host Guide](HOST_GUIDE.md) and
  [Network Guide](NETWORK_GUIDE.md).

## 5. Your data

Siow Client stores only local preferences (including language and Voice & Video quality), your saved
server choice, and your saved session in `%APPDATA%\com.siow.client\settings.json`, plus the local
diagnostic log `client.log` (and an optional `endpoint.txt` only if an administrator created one).
Messages, uploads, accounts, and invitations live on the host's computer. **Sign out** forgets your
saved session on this computer but keeps the saved server; **Change server** forgets both. Uninstalling
keeps these files unless you explicitly opt in to deleting app data.

The ping value is measured to the Siow server over the WebSocket connection. Voice audio and media
travel peer-to-peer, so call latency can differ from the displayed value.
