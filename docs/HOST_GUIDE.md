# Siow Host Guide

This guide is for the person who installs **Siow Host** and runs a Siow server on their own Windows
computer. Siow is distributed as **two separate products** from the same codebase:

| Product | Installer (release asset) | Purpose |
| --- | --- | --- |
| **Siow Host** | `Siow-Host-Setup-x64-<version>.exe` | Creates and operates an independent Siow server: embedded server runtime, first-run setup, Host Dashboard, invitations, network/TLS diagnostics and administration — **plus** the full client experience, so the host can chat, join voice, share a screen and send files while hosting. |
| **Siow Client** | `Siow-Client-Setup-x64-<version>.exe` | Connects to an existing Siow server as a member. Client only: no server runtime, no Host Dashboard, no administration features. |
| **Siow for Android** | `Siow-Android-<version>.apk` | Native Android client that connects to a Siow server. |

Each Siow Host installation is completely independent:

- A fresh Host install starts with **no owner data, no preconfigured server, no certificate/key, no
  database and no saved credentials**. You create your own server name, owner (first admin) account,
  HTTPS certificate/key, domain/public address, network settings and database during first-run setup.
- The new Host creates its own data folder `%APPDATA%\com.siow.host` with a new SQLite database,
  fresh password hashes and randomly generated session tokens. It never reads, imports, connects to
  or deletes another installation's data, and it never auto-connects to any server.
- **No cloud account, VPS, managed hosting or paid service is required by Siow itself.** To reach
  friends outside your local network you need a domain/address that points to your computer and a
  certificate those clients trust (see [Domain and TLS](#4-domain-and-tls) and
  [`NETWORK_GUIDE.md`](NETWORK_GUIDE.md)).

> The default member limit is **5** accounts (the owner counts as one). You can choose any positive
> whole number during setup or later in the Host Dashboard.

## 1. Transport security in one minute

- Everything between Siow clients and the server — sign-in, sessions, messages, files, heartbeat,
  voice and screen-share signaling — uses **HTTPS and WSS on one TCP port** (default **8787**).
- The embedded server refuses to start without a valid certificate and private key when it listens
  on anything other than loopback (`0.0.0.0`). There is **no plaintext fallback** for network binds
  and no silent downgrade.
- Plain HTTP/WS is allowed **only** when *Listen on* is set to **This computer only (127.0.0.1)** —
  a local development/test mode with an explicit acknowledgement.
- The TLS stack prefers **TLS 1.3** and keeps **TLS 1.2** as the compatibility floor. ALPN is
  restricted to `http/1.1`; TLS early data (0-RTT) is disabled.
- Certificates must be valid (not expired, not yet valid), contain a DNS or IP subjectAltName, match
  the private key, and be **trusted by the computers that connect**. Clients validate against the
  operating system trust store and have no bypass option. Self-signed certificates work for the
  host's own app window (see below) but are rejected by ordinary remote clients.
- The host app's own window connects to `https://127.0.0.1:<port>` (and `wss://127.0.0.1:<port>/ws`).
  Because that loopback address does not match a public domain certificate, Siow Host pins its
  WebView2 to the **exact active leaf certificate** of its own running server. This pin applies only
  to the host's embedded window; it never affects remote clients or browsers.
- The certificate and private key are read **in place** at the paths you configure. They are never
  copied into the app data folder, logged or sent to clients. Only the file paths are stored in
  `settings.json`.

See [`NETWORK_GUIDE.md`](NETWORK_GUIDE.md) for obtaining a certificate (domain + ACME client or a
TLS-terminating reverse proxy) and for public IP, DNS and firewall details.

## 2. Install and first-run setup

1. Download `Siow-Host-Setup-x64-<version>.exe` from the GitHub Releases page, verify its SHA-256
   against `SHA256SUMS.txt`, and run it. The installer is per-user (no administrator rights required),
   installs to `%LOCALAPPDATA%\Siow Host`, and creates the **Siow Host** Start Menu shortcut.
2. Open **Siow Host** from the Start Menu. The welcome screen offers **Host a server → Set up my
   server** and **Join a friend → Connect to a server**. Choose **Set up my server**.
3. Fill in the setup form:

   | Field | Notes |
   | --- | --- |
   | Server name | 1–48 characters, shown to everybody (default `Siow`) |
   | Public address friends will use (optional) | Your domain or public HTTPS address, for example `chat.example.com:8787`. A missing scheme becomes `https://`; plain `http://` is accepted only for loopback (`127.0.0.1` / `localhost` / `::1`). Paths, queries, fragments and credentials are rejected. Shown as the primary address in the Host Dashboard; does not change the local listener. |
   | Maximum active members | Default `5`. Any positive whole number. Stored in the server database; lowering it later never removes existing members. |
   | Maximum attachment size (MB) | 1–4096, default 100 |
   | Port | Default **8787**. One TCP port serves the HTTPS API, WSS messaging/signaling and files. Valid range 1024–65535. |
   | Listen on | **All network interfaces (recommended for friends)** binds `0.0.0.0` so friends can connect — this **requires certificates**. Choose *This computer only (127.0.0.1)* for local development/tests. |
   | Your display name | 1–32 characters, shown in chat and voice |
   | Username | 3–24 characters: letters, digits, `.`, `_`, `-` (this becomes the owner / first admin account) |
   | Password / Confirm password | At least 8 characters |
   | Certificate file (`.pem` / `.crt`) | PEM certificate (or full chain) for the domain name friends use. Read in place — never copied or logged. |
   | Private key file (`.pem` / `.key`) | Unencrypted PEM private key matching the certificate (PKCS#1, PKCS#8 or SEC1; exactly one key). Never copied, logged or returned to clients. |
   | Confirmation checkbox | Required when certificates are set: *I confirm the certificate is publicly trusted and matches the address friends will use* |
   | Start the server automatically when Siow Host opens | Enabled by default |

4. **Plain HTTP (loopback only)**: if you leave the certificate fields empty, you may only choose
   *This computer only (127.0.0.1)* and tick *I understand and allow plain HTTP only on 127.0.0.1 for
   local development/testing*. Without HTTPS, messages and files are **not encrypted in transit**; this
   mode exists for local development and automated tests only. The server itself rejects plaintext on
   any non-loopback address.
5. Click **Create & start server**. Siow validates the TLS material (if provided), creates a **new**
   SQLite database under `%APPDATA%\com.siow.host\server\siow.db`, starts listening on the chosen
   port, signs you in as the owner and opens the server. If the certificate is invalid, expired, not
   yet valid, has no subjectAltName, does not match the key or cannot be parsed, startup fails with a
   TLS error and the server does **not** fall back to HTTP.

The owner account is the first administrator: it can create invitation codes, manage the server and
change its configuration. Passwords are stored only as salted **Argon2** hashes. Siow Host has no
default or shared admin account, and does not provide remote password recovery — keep the owner
credentials safe and keep backups (see [Data, backups and recovery](#6-data-backups-and-recovery)).

Everything is stored on this computer. A publicly trusted certificate normally requires a domain name
that you control (see [`NETWORK_GUIDE.md`](NETWORK_GUIDE.md)).

## 3. Host Dashboard

Open the **Host Dashboard** from the server icon in the sidebar header or the user bar at the bottom of
the sidebar (only the host's own session sees it).

- **Server status** — running/stopped, server name, **TCP port 8787** pill, transport badge
  (**HTTPS/WSS enabled** or **Plain HTTP on 127.0.0.1 only**) and **Start server / Stop server /
  Refresh** buttons. Stopping the server disconnects everybody; messages, files and accounts stay on
  disk. Start it again with **Start server** (this is also how configuration changes are applied).
- **Stats** — uptime, online now, total members (out of your member limit) and people in voice.
- **Address for friends** — the optional **Public address** you configured (shown first), local
  (`https://127.0.0.1:8787` when TLS is enabled), LAN (`https://<lan-ip>:8787`, e.g.
  `https://192.168.1.20:8787` — remote/LAN clients still need a certificate whose SAN matches the
  address they use), optional Tailscale/overlay address, and the other addresses reported by the
  server. Use the copy button to copy an address for a friend, for Siow Host's *Connect to a server*
  screen, or for diagnostics.
- **Network diagnostics** (while running) — **Run diagnostics** checks:
  - local TCP listening and, when TLS is enabled, a real local TLS handshake + HTTPS `/api/health`
    request, plus the **HTTPS / WSS transport** panel described below;
  - each LAN interface address (TCP reachable);
  - Windows Firewall rule presence for **`Siow Host (TCP 8787)`** (or your custom port), with a
    **Create firewall rule** button. Windows shows a UAC prompt; the rule opens inbound TCP 8787 only.
    By default the rule covers the *Private* and *Domain* profiles; tick *Also allow on Public networks*
    only if you really use a public network profile;
  - active Windows network profiles and a warning if a profile is Public;
  - your public IP address (**Check public IP**) with a CGNAT hint: compare it with the WAN address in
    your router's admin page. If they differ, your ISP uses CGNAT and classic port forwarding will not
    work — see [`NETWORK_GUIDE.md`](NETWORK_GUIDE.md);
  - Note: Siow can verify this computer, your LAN and local listening state. **Remote reachability from
    the internet and public certificate trust on remote machines are not verified from the host
    computer** — a friend on another network must test it.
- **HTTPS / WSS transport panel** (when TLS is enabled):
  - **Probe result** — "TLS handshake and local health check on port N passed" followed by either
    "Certificate validates against the OS trust store (server name …)" or "TLS handshake works, but the
    chain only validates against itself — not the OS trust store". The second line means remote clients
    will reject the certificate (self-signed/private CA not installed on clients, or the chain is
    incomplete). The probe uses the certificate's first SAN as the TLS server name and connects locally;
    it does not prove external reachability.
  - **Certificate** — subject, issuer, valid-until date, SANs (DNS names and IP addresses), status
    (days remaining / renewal due / expired) and **Client trust** (whether the served chain validates
    against the OS trust store under rustls' webpki rules).
  - **TLS protocols** — `TLS 1.3 – TLS 1.2`.
  - **Private key file** — whether permissions are restricted (best-effort ACL check on Windows via
    `icacls`; on Unix, group/other permission bits are rejected at startup). The key file path itself is
    not shown in diagnostics, logs or any client API.
  - **Hot reload** — reload count, **Reload certificates** button, last reload error (if any), and the
    renewal note. Renewal threshold is shown as *Renewal is due soon* when fewer than 14 days remain
    (for short-lived certificates, one third of their own lifetime is used instead).
- **Certificate renewal (no restart needed)**: replace the certificate and key files **in place** (same
  paths) using your ACME client or manual process. Siow checks the two files every **30 seconds**
  (length + modification time), validates the new pair fully, and hot-reloads it into the running
  listener without dropping connections. A broken, mismatched or expired renewal is rejected and the
  previous, known-good certificate stays active; the failure appears in the panel as *Last reload
  failed* and in the host log. You can also click **Reload certificates** to apply a change immediately.
- **Server configuration** — edit the server name, optional **Public address / domain**, port,
  maximum attachment size, listen address (`0.0.0.0` / `127.0.0.1`), the **certificate / private key
  file paths** (PEM), the **Maximum active members** limit, and the optional music/GIF settings
  described below. Both TLS paths must be provided together or left both empty; listening on all interfaces
  without certificates is refused when saving. **Save configuration** stores the settings. The member
  limit is persisted in the server database and applies immediately while the server is running
  (lowering it never removes existing members); other changes take effect after you **stop and start
  the server** (music and GIF settings also take effect on the next server start). This is how an
  existing server gets a new domain/certificate or a changed port without recreating accounts or data.
- **Router port forwarding** — built-in step-by-step instructions for forwarding **only TCP 8787**
  (or your configured port) to this computer. No other router ports are required for chat, voice or
  screen sharing: WebRTC media is peer-to-peer and needs no inbound router ports. The optional coturn
  relay paragraph lists coturn's own ports (UDP/TCP 3478 and the relay range you configure, e.g.
  UDP 49160–49200) **only if you deliberately run coturn**.
- **CGNAT and restrictive ISPs** — explains the CGNAT situation and overlay/reverse-proxy options.
- **Invitation codes** — create single-use 8-character codes with **New invite code**. Copy a code and
  send it privately to one friend. Each code creates exactly one account; a failed registration does
  not consume the code. Codes created here do not expire on their own, so revoke any code you no
  longer want used — you can revoke unused codes at any time.
- **Members (n/max)** — list of accounts with owner badge and online status.
- **Data folder** — shows the server data directory (`%APPDATA%\com.siow.host`) and has **Open data
  folder**.

### Upgrading an older host configuration

Existing databases, accounts, Argon2 password hashes, sessions, invitations, messages and files are
kept unchanged when you install a newer Siow Host build over the same installation. On first start
after the upgrade:

- If an old configuration listened on all interfaces **without** certificates, Siow moves the listen
  address to `127.0.0.1` so the server is not exposed in plaintext. Add certificate and key paths in
  **Host Dashboard → Server configuration**, save, stop and start the server, and switch *Listen on*
  back to all interfaces when the certificate is ready.
- On clients, old stored remote `http://` endpoints are upgraded to `https://` on the same host and
  port when loaded and are never contacted over plaintext. Saved server choices are never rewritten
  to a different or default server; other ports/paths and loopback development values are unchanged.
  A legacy value containing embedded credentials is left untouched and rejected rather than rewritten.
  The server at the saved address must have HTTPS enabled before a client can connect again.

## 4. Domain and TLS

A network-reachable Siow Host needs a certificate that:

- is issued for the exact domain name or IP address that clients use (a DNS or IP subjectAltName),
- is currently valid (not expired, not yet valid), and
- is **trusted by the devices that connect** — for example a free certificate from Let's Encrypt
  (or another ACME CA), or a private CA whose root is installed in the trust store of every client.
  One exception matters: the Android app trusts only the Android *system* trust store, so a private
  CA that a user installs on their phone is **not** trusted by the app. If Android members will
  join, prefer a publicly trusted certificate (for a hostname that resolves to your LAN address if
  needed) or an overlay network that issues one — see the
  [Android Guide](ANDROID_GUIDE.md#3-certificates-and-lan-servers).

The certificate file must be a PEM certificate or full chain; the private key file must be an
unencrypted PEM key (PKCS#1, PKCS#8 or SEC1, exactly one key) matching the certificate. Siow Host
never generates or bundles certificates or private keys, never reuses another installation's
certificate, and never runs an ACME client itself. Obtain certificates with the ACME client or
reverse proxy of your choice and point Siow Host at the PEM files:

- **Direct listener with your own port (default 8787):** e.g. a domain `chat.example.com` with an A
  record to your public IP, a certificate for `chat.example.com`, a router port forward for TCP 8787,
  and the certificate/key paths entered in Host Setup or **Host Dashboard → Server configuration**.
- **Reverse proxy on port 443 (Caddy / nginx):** the proxy terminates TLS for
  `https://chat.example.com` and forwards to Siow on `127.0.0.1:8787` (preferably with TLS on the
  loopback listener too). Siow Host only accepts ports 1024–65535, so port 443 requires a proxy.
- **Overlay networks (Tailscale / ZeroTier):** HTTPS is still required. Use a certificate for the
  overlay name (for example a Tailscale-issued certificate for the machine's MagicDNS name). A
  private CA installed on clients can work for Windows, but not for the Android app (system trust
  store only). Plain `http://` overlay addresses are rejected.

Renewal is automatic without restarting the server: write the renewed PEM files to the **same paths**
your ACME client already uses; Siow checks them every 30 seconds and hot-reloads a valid pair. An
invalid renewal is rejected and the previous certificate remains active. Restrict the private key
file's permissions to the account running Siow Host (`icacls` on Windows; the Host Dashboard warns
about broad ACLs).

Full DNS, ACME, reverse-proxy and firewall details are in [`NETWORK_GUIDE.md`](NETWORK_GUIDE.md).

## 5. Network and firewall

- **One inbound TCP port** (default **8787**, configurable 1024–65535) carries the HTTPS API, file
  uploads/downloads, WSS real-time messaging and call signaling. Voice and screen-sharing media use
  direct WebRTC peer-to-peer connections (DTLS-SRTP) and need no extra inbound router ports.
- **Windows Firewall:** open **Host Dashboard → Network diagnostics → Run diagnostics** and use
  **Create firewall rule** if the rule `Siow Host (TCP <port>)` is missing. The rule opens inbound TCP
  `<port>` only and covers the *Private* and *Domain* profiles by default; tick *Also allow on Public
  networks* only if you really need it. Manual alternative (elevated PowerShell):

  ```powershell
  New-NetFirewallRule -DisplayName "Siow Host (TCP 8787)" -Direction Inbound -Action Allow `
    -Protocol TCP -LocalPort 8787 -Profile Private,Domain
  ```

- **Router port forwarding (friends outside your LAN):** give the host computer a fixed LAN IP (DHCP
  reservation), then forward external **TCP `<port>`** (default 8787) to that LAN IP on internal **TCP
  `<port>`** — TCP only. If you use a reverse proxy on 443, forward TCP 443 (and 80 if needed for ACME
  or redirects) to the proxy instead and keep the Siow listener loopback-only/closed on the router.
- **LAN friends:** they can use `https://<host-lan-ip>:<port>` if the certificate covers that name/IP
  and is trusted on their computer.
- **CGNAT / restrictive ISPs:** compare the Host Dashboard's **Check public IP** result with your
  router's WAN address. If they differ, port forwarding cannot work; use a private overlay network
  (Tailscale / ZeroTier) **with HTTPS**, or a reachable reverse proxy/TURN host. See
  [`NETWORK_GUIDE.md`](NETWORK_GUIDE.md) §3.
- **Remote verification:** the Host Dashboard proves local and LAN listening only. Ask a friend on
  another network to connect (for example open `https://<your-domain>:<port>/api/health` and confirm
  `"secure":true`).
- **Optional TURN relay (coturn):** voice and screen sharing try direct P2P first. TURN is optional
  and only useful when restrictive networks block direct media; it is not bundled or required by
  Siow. See [`NETWORK_GUIDE.md`](NETWORK_GUIDE.md) §5.

## 6. Data, backups and recovery

All persistent Siow Host state lives in the per-user app data folder `%APPDATA%\com.siow.host`
(shown in **Host Dashboard → Data folder** with an **Open data folder** button):

| Path | Contents |
| --- | --- |
| `%APPDATA%\com.siow.host\settings.json` | App preferences (language, audio devices, **Voice & Video quality**), saved host configuration (server name, public address, port, bind address, max upload, max members, TLS certificate/key file paths, owner username, music/GIF settings), optional saved host session |
| `%APPDATA%\com.siow.host\desktop.json` | Desktop integration preferences (for example close-to-tray/auto-start options) |
| `%APPDATA%\com.siow.host\server\siow.db` | SQLite database: users (Argon2 password hashes), channels, messages, invitations, sessions, member limit and server settings |
| `%APPDATA%\com.siow.host\server\files\` | Uploaded attachments |

The program files live separately under `%LOCALAPPDATA%\Siow Host`. Certificate and private key
files stay at the paths you chose; Siow reads them in place and never copies the private key into its
data folder, logs or backups. Back those files up with your ACME client or secret store separately.

The music bot keeps its sessions, queues, search contexts and decoded audio **in memory only**: no
audio or media is written to disk or logs. The text replies to music commands are ordinary chat
messages persisted in `siow.db` and authored by the synthetic bot account **Siow Music** (user id
`siow-music-bot`, username `siow_music`); the commands users type are not stored as chat. Music
settings (`maxMusicSessions`, `musicAllowHttpHosts`, `jamendoClientId`) are stored in `settings.json`
with the rest of the host configuration; the Jamendo client ID is kept host-side and is never sent to
clients.

### Back up

1. Stop the server in the Host Dashboard (or close Siow Host entirely) so the database is not being
   written while you copy it.
2. Copy the whole `%APPDATA%\com.siow.host` folder to a safe place (an encrypted drive or your own
   backup location). That folder contains the database, uploaded files and settings; keeping copies of
   older backups lets you roll back after a mistake.
3. Back up the TLS certificate and private key files separately (for example wherever your ACME
   client stores them), and keep your owner username/password in a password manager.

### Restore or move to another computer

1. Install the same or a newer Siow Host version on the other computer and close it without running
   first-run setup.
2. Copy your backup folder to `%APPDATA%\com.siow.host` for that Windows user.
3. Copy the certificate and key files to the same paths configured in `settings.json` (or edit the
   paths in **Host Dashboard → Server configuration** after signing in), then start Siow Host and the
   server. Accounts, messages, uploads, invitations and settings are preserved.

### Recover from a failed session or a bad change

- If the saved host session token is no longer valid (for example after restoring an older backup),
  Siow Host keeps the server configuration and asks you to sign in with the owner account again.
- If a certificate renewal is broken, Siow Host keeps serving the previous valid certificate and shows
  the reload error in **Host Dashboard → HTTPS / WSS transport**; fix the PEM files or restore the
  previous certificate/key pair and click **Reload certificates**.
- If you change port, bind address or certificates, stop the server before starting it again; if a new
  configuration fails to start, check the error in the Host Dashboard or restore the previous
  `settings.json` from a backup.
- If the database or uploaded files are lost or corrupted, stop Siow Host and restore
  `%APPDATA%\com.siow.host` from your latest backup.
- Siow does not provide a remote password reset. If the owner password is lost, restore a backup that
  has a known password, or create a fresh server; keep the owner credentials in a safe place.

### Updates without data loss

- Download the newer `Siow-Host-Setup-x64-<version>.exe`, verify its SHA-256, stop the server, and
  run the installer over the existing installation. The program files and shortcuts are updated in
  place; `%APPDATA%\com.siow.host` (database, uploads, settings) is left untouched.
- Old databases are migrated additively and safely on first start; existing accounts, password
  hashes, messages, uploads, invitations and sessions are kept.
- Siow Host and Siow Client are separate products with separate install folders and data folders
  (`com.siow.host` vs `com.siow.client`); each upgrades independently. Installing or uninstalling one
  never touches the other.
- Back up `%APPDATA%\com.siow.host` before a major upgrade or configuration change.

### Uninstall and data retention

Uninstall from **Settings → Apps → Installed apps** (or **Add or remove programs**), or run
`uninstall.exe` in `%LOCALAPPDATA%\Siow Host`.

- Uninstalling removes the program files, shortcuts and uninstall entry. It **does not delete your
  data by default**: `%APPDATA%\com.siow.host` (database, uploads, settings) remains untouched so you
  can reinstall and keep your server. Certificate and key files at the paths you chose are never
  touched.
- Deleting app data is strictly opt-in:
  - Silent uninstall removes data only with the explicit `/DELETEAPPDATA` switch:
    `uninstall.exe /S /DELETEAPPDATA`
  - In the interactive uninstaller, tick the data-deletion checkbox only if you really want to erase
    all messages, uploads, accounts and settings.
- The new Siow Host uses `%APPDATA%\com.siow.host` only. It never reads, migrates or deletes any
  legacy or other product's data folder.

## 7. Connecting clients

1. **Siow Host itself** includes the full client experience: after setup, the host is signed in as
   the owner and can use every channel, voice, screen share and file feature. The **Hosting** badge
   appears in the sidebar. The host can also use **Join a friend → Connect to a server** to reach a
   different server; addresses entered there are treated as `https://` unless they are loopback
   development addresses.
2. **Siow Client (Windows):** friends install Siow Client, enter **your** server's HTTPS address on
   first launch (for example `https://chat.example.com:8787` or, on the same LAN with a matching
   trusted certificate, `https://192.168.1.20:8787`), press **Check server**, then sign in or register
   with an invitation code. The address is saved on their computer; **Change server** switches to a
   different server. No public release asset targets any particular server. A packager may set an
   optional prefill (`VITE_SIOW_SERVER_URL` at build time, or `SIOW_CLIENT_ENDPOINT` /
   `%APPDATA%\com.siow.client\endpoint.txt` at runtime — see [`.env.client.example`](../.env.client.example)
   and [`CLIENT_GUIDE.md`](CLIENT_GUIDE.md)), but it only appears as an editable suggestion in the
   first-run form and is never contacted automatically or used in place of a saved choice. The
   certificate must match that address and be trusted by the client computer; there is no certificate
   bypass.
3. **Siow for Android:** install the APK, enter the same HTTPS server address on the connect screen,
   and sign in or register with an invitation code. An optional build-time prefill (`SIOW_SERVER_URL`
   / `-PsiowServerUrl`) only prefills the editable form. See the [Android Guide](ANDROID_GUIDE.md).
4. **Invite friends:** open **Host Dashboard → Invitation codes → New invite code**, copy the
   single-use 8-character code, and send it privately to one friend. They open **Register with invite**,
   enter the code, choose a display name, username and password, and click **Create account & connect**.
   Each code creates exactly one account; a failed registration does not consume the code. The server
   rejects new registrations when the member limit is reached.

Clients validate the server certificate against their operating system trust store and reject invalid,
expired, untrusted or hostname-mismatched certificates; a failure appears as a connection error or the
*Can't connect right now* card with no bypass. For LAN friends the certificate must include the LAN IP
or hostname they type in its Subject Alternative Name, and its CA must be trusted on their device. If
the server is stopped or unreachable on a later launch, clients reconnect automatically when it is back.
See the [Network Guide](NETWORK_GUIDE.md) for LAN certificate setup without a public domain, remote DNS,
port forwarding, CGNAT, and optional separately hosted TURN.

## 8. Hosting and participating at the same time

- The host session behaves like any other client: text channels (`#general`, …), voice channel
  (`Lounge`), file uploads, screen sharing. Hosting is indicated by the *Hosting* badge in the
  sidebar.
- **Voice & Video quality** (**Settings → Voice & Network → Voice & Video**) works identically while
  hosting: voice profiles (**Low bandwidth** 24 kbps mono + DTX, **Balanced** 48 kbps mono, **High
  quality** 96 kbps stereo; all with Opus FEC) and screen-share quality (**480p / 720p / 1080p /
  Source**, **15 / 30 / 60 FPS**, **Low / Balanced / High / Custom** 300–12000 kbps; default 720p,
  30 FPS, Balanced). Preferences are per-user and stored locally in
  `%APPDATA%\com.siow.host\settings.json` under `mediaQuality` — they are **not** part of the server
  configuration and are never applied to other members. While sharing, click the quality pill in the
  share panel to adjust live and see the actual applied capture quality; voice changes apply live when
  the call can renegotiate, otherwise from your next voice connection. See
  [`CLIENT_GUIDE.md`](CLIENT_GUIDE.md) for the full behaviour and notices.
- **Voice / screen-share media encryption**: media is sent directly between participants with WebRTC
  **DTLS-SRTP**; the server carries signaling only and never receives media keys. The voice room shows
  a per-peer badge — *Media encrypted (DTLS-SRTP)* with the negotiated DTLS version/cipher and SRTP
  cipher when the transport reports `dtlsState = connected` and an active SRTP cipher — or a verifying
  / unverified / unavailable state.
- **Sign out / disconnect** from the sidebar or **Settings → Sign out**:
  - As the host this stops the server and returns to the welcome screen; data, accounts and the host
    configuration stay. Start hosting again from the welcome card (**Start your server**) with your
    owner password.
- **Auto-start**: if enabled, opening Siow Host starts the server automatically and resumes your
  host session.
- If the server is stopped or crashes, clients show an offline/reconnecting banner and automatically
  reconnect when the server is back (Siow retries with increasing delays; *Reconnect now* tries
  immediately). The sidebar connection pill shows **Reconnecting...** and `-- ms` during the outage
  and returns to a live `NN ms` value once the connection is restored.

## 9. Security notes

- Passwords are hashed with Argon2; login and registration are rate-limited. Invitations are
  single-use. Each installation generates fresh random session tokens (stored only as hashes) and its
  own database — no accounts, sessions, secrets, certificates or data are shared with any other
  installation.
- Remote traffic is TLS-only: HTTPS for REST/auth/files/heartbeat, WSS for messaging and WebRTC
  signaling. Security headers include HSTS (when TLS is enabled), `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, a restrictive `Permissions-Policy`, a
  default `Content-Security-Policy` and `Cache-Control: no-store`.
- Clients trust the operating system certificate store and reject invalid, expired, untrusted or
  hostname-mismatched certificates; there is no “ignore certificate” option. Only the host app's own
  WebView2 window has the narrowly scoped exact-certificate pin for its own loopback listener.
- Messages and files are stored on the host computer and are readable by the host; TLS protects them
  in transit, not from the server operator. Voice and screen media are DTLS-SRTP-encrypted between
  participants.
- Plain HTTP/WS exists only for loopback (`127.0.0.1` / `localhost` / `::1`) development and tests.
- The music bot makes outbound HTTPS requests from the host computer to its catalog providers
  (Internet Archive, Wikimedia Commons, optional Jamendo), to Radio Browser for `/radio`, and to the
  audio/radio URLs users request (plain HTTP only for hostnames you explicitly allowlist). Private,
  loopback, link-local and reserved addresses are always blocked after DNS resolution and on every
  redirect hop. Music commands, discovery searches and audio fetches are rate-limited server-side.
- Optional GIF provider API keys and Jamendo client IDs are kept host-side in `settings.json` and are
  never sent to clients.
- Only expose the single Siow TCP port (8787 by default). Do not forward other ports unless you
  intentionally operate an optional TURN (coturn) relay. See [`NETWORK_GUIDE.md`](NETWORK_GUIDE.md).

## 10. Music bot (`Siow Music`)

Siow includes a command-driven, server-hosted music bot. Users type **slash commands in chat**
(`/help`, `/search`, `/play`, `/radio`, `/queue`, `/pause`, …) and the bot answers with chat messages
and plays audio into a voice channel. It is not a fake/visual-only participant: the server itself is a
real WebRTC audio endpoint, and every listener receives a normal Opus audio track in the voice room.

- **Commands are not chat.** A slash-prefixed message is sent over the WebSocket as `music.command` and
  is never stored or broadcast as user chat. Every answer is posted by the synthetic **Siow Music** bot
  (`siow-music-bot`, username `siow_music`, not a database account) as a normal persisted chat message
  with a **Bot** badge (`data-bot="true"`), localized in English (LTR) or Persian (RTL) according to
  the requesting client's language. Parsing/validation errors are bot replies; rate-limit rejections are
  returned to the requesting client as a WebSocket error instead.
- **No panel is required.** There is no separate Music panel; command replies, the shared queue,
  playback state, the **Siow Music** voice tile and live radio titles are synchronized to every client
  viewing the channel through the WebSocket state/events, with a REST mirror at
  `GET/POST /api/channels/{id}/music`. The bot tile is shown inside the voice room while a session
  exists.

### How it works

- While a music session is active, the server adds the synthetic participant **Siow Music** to the
  voice-room snapshot. Each listener's browser opens a regular WebRTC peer connection to it (the browser
  stays the offerer; the server answers through the existing signaling WebSocket) and receives **one
  Opus 48 kHz / 20 ms stereo track** over DTLS-SRTP. No inbound router port or firewall rule is opened;
  the bot peer currently uses host ICE candidates only, so listeners separated from the host by
  NAT/firewall may not receive bot audio until server-side TURN/ICE configuration is added. Voice and
  screen sharing between people still uses the optional TURN relay as before.
- The server fetches provider API responses and audio itself (`reqwest`) through a validating DNS
  resolver with per-hop redirect checks, decodes the audio in pure Rust (`symphonia` for MP3,
  AAC/ADTS/MP4, Ogg Vorbis, FLAC and WAV; Ogg Opus packets are demuxed/depacketized with `ogg`) and
  sends real-time paced Opus frames from bounded buffers. No FFmpeg or other external program is
  required, no host microphone/speaker is captured, and **no new inbound port** is opened. Live
  Icecast/Shoutcast streams provide ICY titles; titles, artists and cover art are read from file tags.
- Media for the bot is generated by the server (unlike human-to-human calls, which stay peer-to-peer).
  The server never records or stores audio; sessions, queues and search contexts live in memory only.
  Bot replies are ordinary chat messages and are therefore part of chat history.
- **Sessions:** one session per voice channel, at most 2 concurrent sessions server-wide by default
  (configurable 1–8). A session starts when someone plays, queues, or runs `/join`, and ends on `/stop`
  or `/leave`, when the voice channel is deleted, or when the server stops; the bot leaves the room
  automatically. The shared queue holds up to **50** tracks, duplicate URLs are rejected, finite tracks
  auto-advance, and live radio never auto-advances.

### Commands

Commands are case-insensitive, must start with `/`, are limited to 2200 characters (search/radio
queries 200 characters), and reject control characters. Persian/Arabic-Indic digits are accepted as
numbers (`/play ۲` = `/play 2`). Type them in any text channel where you can use music while you are
in a voice channel.

| Command | Aliases | What it does |
| --- | --- | --- |
| `/help` | `/h`, `/commands` | List every command and the licensing note |
| `/search <text>` | `/find` | Search the online catalogs and list numbered, playable, licensed results without playing |
| `/play <song or artist>` | `/p` | Search online catalogs: one match plays immediately in your voice channel (or is listed if no voice target exists); several matches are listed for `/play <number>` |
| `/play <number>` | `/p` | Play/queue the numbered result from **your** last `/search` or `/radio` list in this channel |
| `/play <URL>` | `/p` | Play or queue a direct audio file or radio stream URL |
| `/radio <station or query>` | `/station` | Search public internet radio stations (one match plays immediately if a voice target exists, otherwise numbered list) |
| `/queue` | `/q` | Show the current track and the waiting queue with numbers |
| `/nowplaying` | `/np` | Show the current track, provider and license, status and queue summary |
| `/pause`, `/resume` | `/unpause` | Pause or resume the current track |
| `/skip` | `/next` | Skip to the next queued track |
| `/stop` | — | Stop playback, clear the queue, end the session and remove the bot from voice |
| `/leave` | — | Make the bot leave the voice channel and end the session |
| `/clear` | — | Clear the waiting queue (current track keeps playing) |
| `/remove <number>` | `/rm` | Remove a waiting track by its `/queue` number |
| `/volume <0-100>` | `/vol` | Set the shared playback volume (applied before Opus encoding) |
| `/shuffle` | `/sh` | Toggle shuffle for the queue; `/shuffle on` / `/shuffle off` also accepted |
| `/repeat <off\|one\|all>` | `/loop` | Set the repeat mode |
| `/join` | — | Bring Siow Music into your voice channel (idle) |

**Target voice channel:** the bot uses the voice channel you are currently connected to. If you are
not in voice, it falls back to the origin channel when that is a usable voice channel, or to an active
session room you can access. Every voice target must be a voice channel you can view and where you have
**Use music**. Otherwise the bot replies that you must join a voice channel first.

**Search contexts:** search and radio results are stored in memory per user + origin channel, capped at
512 contexts (oldest evicted), and expire after **5 minutes**. `/play <number>` only sees the results
shown in that user's last list in that channel (the displayed prefix), so another user or channel cannot
select your result index. An empty search does not overwrite stored results. Ending the session with
`/stop` or `/leave`, deleting the channel, or restarting the server also clears the channel's stored
results.

### Discovery, providers and licensing

Online discovery (`/search`, `/play <query>`, `/radio`) runs on the server against these providers:

| Provider | Endpoint | Notes |
| --- | --- | --- |
| **Internet Archive** | `archive.org` Advanced Search + item metadata | Default enabled; catalog audio only |
| **Wikimedia Commons** | `commons.wikimedia.org` MediaWiki API | Default enabled; audio files with explicit licenses |
| **Jamendo** | `api.jamendo.com` | **Only** when the host configures a Jamendo client ID; empty disables it |
| **Radio Browser** | `de1.api.radio-browser.info` | `/radio` only; public station directory |

- Results are interleaved across providers (at most 5 per provider, at most 12 total), de-duplicated by
  URL, and ordered deterministically. A failing provider is isolated; if every provider fails the bot
  says discovery is unavailable (direct URLs and radio still work), and if nothing playable is found it
  says so.
- **Licensing policy:** catalog audio is offered only when its license explicitly classifies as
  **Public Domain**, **CC0 1.0**, **CC BY** or **CC BY-SA**. Non-commercial (NC), no-derivatives (ND)
  and unknown licenses are filtered out. Search results show `Provider: … · License: … (verified) (url)
  · Playable: yes`.
- **Unverified sources:** direct user-supplied URLs are labeled `User-supplied URL — license not
  verified by Siow`, and Radio Browser stations are labeled `Public internet radio stream — license not
  verified by Siow`. Only stream the latter where you have the right to do so.
- **Radio filters:** stations using HLS, failing the directory's last-check status, or using codecs
  other than MP3, AAC, AAC+, Ogg, Opus or FLAC are filtered out; the stream URL must also pass the URL
  policy below.

### Supported audio sources

| Source | Supported |
| --- | --- |
| Direct audio URLs: MP3, AAC (ADTS/MP4), Ogg Vorbis, Ogg Opus, FLAC, WAV over HTTPS (plain HTTP only for owner-allowlisted hostnames) | Yes — finite tracks, auto-advance when finished |
| Icecast / Shoutcast-compatible internet radio streams (MP3, AAC, Ogg, Opus, FLAC) with optional ICY metadata | Yes — shown as **Radio stream** with a **LIVE** badge and live “Artist - Title” updates |
| Licensed catalog audio discovered via `/search`, `/play <query>`, `/radio` | Yes — Internet Archive, Wikimedia Commons, optional Jamendo, Radio Browser |
| Web pages, YouTube, Spotify, SoundCloud, playlists, HLS/`.m3u8` or DRM streams | **No** — only direct audio URLs / stream endpoints and provider results are fetched |
| Local files on the server or client computer | **No** — URLs only; private/loopback addresses are blocked |

### Permissions and rate limits

| Permission | Default roles | Meaning |
| --- | --- | --- |
| **Use music** (`use_music`) | Owner, Administrator, Moderator, Member | Required to send music commands in a channel (origin channel must be visible and allow it) and to target a voice channel with the bot; all standard commands and controls need only this permission |
| **Manage music playback** (`manage_music`) | Owner, Administrator, Moderator | Retained configurable channel permission for administrative integrations; ordinary chat commands and controls do **not** require it |

Both permissions support per-channel **allow / deny / inherit** overrides in the Host Dashboard
(Channel permissions). Denying **Use music** disables music commands for that channel. Existing
installations are migrated automatically when the server starts: the permissions are added to the
default role mapping (additive, backward compatible; existing channels, messages, accounts and
overrides are untouched).

Server-side rate limits (never weakened for tests):

- Per WebSocket connection: `music.*` bucket **60 messages / 10 s**.
- Commands: **20 / 10 s per user** and **40 / 10 s per channel**.
- Search-triggering commands (`/search`, `/radio`, `/play <query>`): **8 / 30 s per user** and
  **16 / 30 s per channel**. Exceeding this returns a WebSocket `rate_limited` error to the client
  instead of a bot chat message.

### URL, security and resource safety

- **HTTPS only by default.** Plain `http://` URLs are rejected. If a legal radio station or audio host
  only serves `http://`, the owner can explicitly allowlist that exact hostname (see below).
- **Private networks are always blocked** after DNS resolution and on every redirect hop: loopback,
  private, link-local, carrier-grade NAT, multicast, broadcast, unspecified and other reserved ranges
  are refused (SSRF protection), including numeric/hex IP tricks and userinfo/credential URLs.
- Redirects are re-validated per hop, limited to 5 hops; URLs are limited to 2048 characters.
  Connections time out after 10 s, reads after 12 s (test-only flag can shorten this), provider
  requests time out after `min(read timeout, 8 s)` and provider JSON responses are capped at 512 KiB.
  Finite tracks are capped at 256 MiB. Ogg/MP3/AAC/WAV etc. are content-sniffed and validated; invalid
  or corrupted audio produces a localized bot error and does not start playback.
- Commands are parsed and permission-checked on the server; reply texts are capped at 3800 characters
  and built from fixed English/Persian templates. Errors (not found, unsupported content type,
  unsupported format/codec, invalid/corrupt audio, blocked host/address, insecure scheme, decode
  failure, queue full, duplicates, no session, no/expired search results) are posted as bot chat
  messages, and sessions clean up safely.
- All channel permission checks and rate limits happen on the server; the client composer only
  prevents obviously invalid input (overlong command, missing **Use music**).

### Server settings

In **Host Dashboard → Server configuration** (changes take effect the next time the server starts):

- **Maximum concurrent music sessions (1–8)**: at most this many voice channels can have an active
  music session at once (default **2**; one session per voice channel). Flag:
  `--music-max-sessions <1-8>` for `siow-server.exe`.
- **Plain HTTP music host exceptions**: an optional owner-managed list of hostnames (one per line,
  hostname only — no scheme, port, path or credentials) for which `http://` URLs are allowed. Leave
  empty to require HTTPS for everything. These hosts are fetched unencrypted, so audio, stream and
  metadata are exposed on your network; private/loopback addresses remain blocked. Flag: repeated
  `--music-allow-http-host <host>`.
- **Jamendo client ID** (optional, 1–128 characters `[A-Za-z0-9._-]`): enables the Jamendo catalog
  provider. The value is kept host-side, is never sent to clients or written to bot replies, and
  clearing the field disables Jamendo. Flag: `--jamendo-client-id <id>`.

`siow-server.exe` validates these flags and exits with status 2 on invalid values. Music sessions,
queues, search contexts and audio are in memory only; see [Data, backups and recovery](#6-data-backups-and-recovery)
for data stored on disk.

### Troubleshooting

| Symptom | What to check |
| --- | --- |
| Typing `/…` and Enter does nothing / composer refuses the command | You need channel access and **Use music** in the channel where you type. Commands longer than 2200 characters are rejected. Check role/channel permissions with the host. |
| "Join a voice channel first…" | Join a voice channel before running playback commands, or use a channel/voice room you can access with **Use music**. |
| Nothing audible although the bot replies "Now playing" | Join the voice channel, check you are not deafened and check your output device in Settings → Voice & Network. The bot peer uses host ICE candidates only, so listeners behind NAT/firewall may need a TURN/network fix on the host side. |
| "You are using music commands too quickly" / rate-limit error | Wait a few seconds (commands: 20/10 s) or 30 s for searches; rate limits are enforced server-side. |
| "Online music discovery is unavailable right now…" | All catalog providers failed or timed out; retry later, or use `/play <direct audio URL>` / `/radio <station>`. |
| No results from `/search` or `/radio` | Only public-domain, CC0, CC BY and CC BY-SA catalog audio is offered; try a different query, a direct URL, or `--jamendo-client-id` if you expect Jamendo results. |
| "Those search results have expired" / "There are no active search results for this channel" | Results last 5 minutes and belong to the user + channel that ran the search; run `/search` again. `/stop` and `/leave` also clear stored results. |
| "That track is already playing or in the queue" / "The queue is full (maximum 50 tracks)" | Use `/queue`, `/remove <n>` or `/clear` before adding more. |
| "There is no active music session in that voice channel" | Nothing is playing/joined there; start with `/play` or `/join`. |
| "The server has reached its limit of concurrent music sessions" | Another voice channel is already using a session; `/stop` it, or raise the limit in the Host Dashboard (restart required). |
| "This link uses plain HTTP…" | Use an `https://` URL, or ask the host to allowlist the station hostname (see above). |
| "This host is blocked…" / "This address points to a private…" | The URL points to a local/private address or contains credentials. Use a public HTTPS URL. |
| "The audio source was not found" / "did not return a supported audio stream" | The link is a web page or returned 404/HTML — use the direct audio file or stream URL. |
| "This audio format or codec is not supported" / "invalid or malformed" | Use MP3, AAC (ADTS/MP4), Ogg Vorbis/Opus, FLAC or WAV. HLS/`.m3u8`, DRM, YouTube/Spotify/SoundCloud and web pages are not supported. |
| Persian replies show left-to-right or English replies right-to-left | The bot replies in the language of the requesting client; switch the client language in Settings → General (Persian RTL / English LTR). Bot messages use `dir="auto"`. |

## 11. Advanced: headless server binary

The Host installer includes `siow-server.exe` next to `siow.exe` in `%LOCALAPPDATA%\Siow Host`. It is
the same embedded server runtime without the desktop UI, intended for advanced/scripted use and
automated tests; normal hosting should use the Siow Host app and its Host Dashboard.

```text
siow-server.exe --data-dir <dir> --bind <addr> --port <port> --name <name>
                [--public-endpoint <https-url>] [--max-upload-mb <MB>]
                --tls-cert <pem> --tls-key <pem>
                [--owner-user <user> --owner-pass <password> --owner-display <name>]
                [--music-max-sessions <1-8>] [--music-allow-http-host <host>]...
                [--jamendo-client-id <id>]
```

- The default data directory is `%APPDATA%\com.siow.host\server` (the same per-user server data
  folder as the Siow Host app, created fresh when it does not exist); use `--data-dir` to point it at
  an isolated data directory instead.
- The same TLS rule applies: non-loopback binds require a valid `--tls-cert` and `--tls-key` pair and
  plaintext is accepted only on loopback.
- `--public-endpoint` accepts the same values as the Host Setup field (HTTPS required except
  loopback).
- The process prints one `SIOW_READY {...}` line with the server info after it starts listening and
  stops cleanly on Ctrl+C. Do not run a second server against the same data directory or port.
