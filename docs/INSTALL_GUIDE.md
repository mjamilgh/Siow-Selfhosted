# Siow — Installation Guide

Siow is distributed as **two separate Windows products** built from the same source code, plus a
native Android client:

| Installer / package | Use it if you want to… | What it contains |
| --- | --- | --- |
| `Siow-Host-Setup-x64-<version>.exe` | **create and host** your own Siow server on this computer (and also chat, talk, and share your screen) | Complete embedded server runtime (`siow-server.exe`), Host Dashboard, first-run setup, independent database and file storage, invitations, network/TLS diagnostics, configuration, **and** all client features |
| `Siow-Client-Setup-x64-<version>.exe` | **join** an existing Siow server as a member | Client only: enter the server address, sign in or register with an invitation, then chat, use voice, share screens, and exchange files. Hosting and server administration are compiled out. |
| `Siow-Android-<version>.apk` | join from an Android phone or tablet | Native Android client; connects to any Siow server over HTTPS/WSS. |
| `Siow-Android-<version>.aab` | distribute through an app bundle store | Android App Bundle built and signed from the same release code. Most direct installs should use the APK. |

Both Windows installers are self-contained NSIS packages for **Windows 10 or 11, 64-bit**. You do
**not** need Rust, Node.js, Python, a database, or any other development tooling. If Microsoft Edge
WebView2 is missing, the installer includes the WebView2 bootstrapper and installs it.

> **Distribution note:** release assets are published on the repository's GitHub Releases page with
> a `SHA256SUMS.txt` file. Installers and build outputs are never stored in Git history. Each Host
> installation is independent and starts with no preconfigured server, owner account, certificate,
> database, or saved data.

## 1. Install

1. Download the files you need from GitHub Releases and compare every file's SHA-256 with
   `SHA256SUMS.txt` before running it:

   ```powershell
   Get-FileHash .\Siow-Client-Setup-x64-1.0.0.exe -Algorithm SHA256
   ```

   On Linux/macOS: `sha256sum -c SHA256SUMS.txt`.
2. Run the Windows installer and follow the wizard. The default installation is **per-user** and
   does not require administrator rights:
   - **Siow Host** installs to `%LOCALAPPDATA%\Siow Host`
   - **Siow Client** installs to `%LOCALAPPDATA%\Siow Client`
3. Keep the desktop shortcut option enabled if you want a shortcut on the desktop (`Siow Host` or
   `Siow Client`). A Start Menu shortcut is created under **Siow Host** or **Siow Client**.
4. Start the app from the shortcut or the Start Menu. The uninstaller registers **Siow Host** or
   **Siow Client** in *Installed apps* / *Add or remove programs*.

Siow Host and Siow Client are separate products with separate installation folders, Start Menu
entries, and data folders (`%APPDATA%\com.siow.host` vs `%APPDATA%\com.siow.client`), so both can be
installed on the same computer without interfering with each other.

For Android, copy the APK to the device (or use `adb install Siow-Android-<version>.apk`), allow
installation from your browser/file manager when prompted, and open the app. See the
[Android Guide](ANDROID_GUIDE.md).

### Silent / scripted installation (optional)

The NSIS installers accept the standard Tauri flags:

```powershell
Siow-Host-Setup-x64-<version>.exe /S       # silent install, creates desktop + Start Menu shortcuts
Siow-Host-Setup-x64-<version>.exe /S /NS   # silent install without shortcuts
Siow-Host-Setup-x64-<version>.exe /S /P    # passive (progress bar only)
```

The same flags work for `Siow-Client-Setup-x64-<version>.exe`.

### Signing and SmartScreen

- **Windows installers are not Authenticode-signed.** Windows SmartScreen may show an
  unknown-publisher warning; choose *More info → Run anyway* only after confirming the SHA-256 hash
  matches `SHA256SUMS.txt`. For public distribution, sign the installers with your own code-signing
  certificate.
- **Android release builds are signed** with the release key (APK Signature Scheme v2 and a
  signed AAB). Verify with `apksigner verify --verbose Siow-Android-1.0.0.apk` and `jarsigner
  -verify Siow-Android-1.0.0.aab`. Android only installs updates signed with the same key.

## 2. Transport security (HTTPS + WSS)

All host↔client traffic — sign-in, sessions, messages, files, heartbeat, and call signaling — is
protected with TLS (**HTTPS** for the API/files, **WSS** for messaging/signaling) on the same single
TCP port (default **8787**).

- **Siow Host** refuses to start on anything other than loopback (`127.0.0.1`) without a certificate
  and private key (PEM files). There is no plaintext fallback for network binds and no silent
  downgrade. Certificate and key files are read in place — never copied into app data, never logged,
  and never sent to clients. The TLS stack prefers **TLS 1.3**, keeps **TLS 1.2** as the minimum,
  uses ALPN `http/1.1`, and disables 0-RTT.
- **Plain HTTP/WS is allowed only on loopback** (`127.0.0.1` / `localhost` / `::1`), for local
  development and automated tests, with an explicit acknowledgement in the setup form. It is never
  used for remote or LAN addresses.
- **Siow Client and Siow for Android** connect only over `https://` / `wss://` for any remote or LAN
  server, validate the server certificate against the operating system/device trust store with
  hostname/IP matching, refuse redirects, block downgrades, and offer **no certificate bypass**.
- **Certificate requirements:** valid (not expired, not yet valid), one or more DNS or IP
  subjectAltNames matching the address clients use, matching unencrypted PEM private key, and
  **trusted by the devices that connect** — a publicly trusted CA such as Let's Encrypt, or a private
  CA installed in the trust store of every client device. Note the Android exception below: the
  Android app trusts only the Android *system* trust store, so a user-installed private CA does not
  work there. A certificate that does not include the exact LAN IP or hostname clients type is
  rejected. Self-signed certificates work
  only for the Host's own app window (Siow Host pins that window to its own active certificate on
  `127.0.0.1:<port>`) and are rejected by ordinary remote clients.
- **Renewal without restart:** replace the certificate and key files in place (for example with an
  ACME client). Siow checks them every 30 seconds and hot-reloads a valid renewed pair; a broken
  renewal leaves the previous certificate active and reports the error. **Reload certificates** in
  the Host Dashboard applies a change immediately.
- **No automatic network changes:** Siow never changes firewall rules, router port forwarding, DNS,
  or certificates on its own. The Host Dashboard offers a **Create firewall rule** button that
  triggers a Windows UAC prompt, and documents manual steps.
- **No hidden server address:** Siow Client and Android start with an address form unless a packager
  deliberately built in a prefill. The optional prefill (`VITE_SIOW_SERVER_URL` at build time,
  or the runtime `SIOW_CLIENT_ENDPOINT` / `%APPDATA%\com.siow.client\endpoint.txt` on Windows;
  `siowServerUrl` / `SIOW_SERVER_URL` on Android) is only shown in the editable form and is never
  contacted automatically. A saved user choice always takes precedence.
- **Siow Host** has no preset server endpoint; it starts your own server and accepts the addresses
  clients use. See the [Network Guide](NETWORK_GUIDE.md) for LAN, DNS, ACME, and reverse-proxy
  requirements.

## 3. First launch

- **Siow Host:** the welcome screen offers **Host a server → Set up my server** and **Join a friend →
  Connect to a server**. First-run setup creates the owner (first admin) account, a fresh database
  under `%APPDATA%\com.siow.host\server\siow.db`, and the server configuration. See the
  [Host Guide](HOST_GUIDE.md).
- **Siow Client:** the first screen asks for your **server address**. Enter the host's HTTPS address
  (for example `https://chat.example.com:8787` or `https://192.168.1.20:8787`) and press **Check
  server**. Once the server answers, the app shows its name, member count, and the sign-in /
  invitation form. Your chosen address is saved for later launches. If a prefill was configured, it
  appears in the field with a note that you can change it. See the [Client Guide](CLIENT_GUIDE.md).
- **Siow for Android:** enter the server's HTTPS address on the connect screen, press **Check** (or
  simply continue), then sign in or register with an invitation code. See the [Android
  Guide](ANDROID_GUIDE.md).

The interface starts in Persian (right-to-left). Use the language switch at the top of the welcome /
connect screen or **Settings → General → Interface language** to switch to English.

## 4. Upgrading

Run the installer of the **same product** (newer version) over the existing installation. The
installer upgrades the program files in place and **keeps all user data**:

- **Siow Host:** `%APPDATA%\com.siow.host\settings.json`, `desktop.json`, and the whole
  `%APPDATA%\com.siow.host\server\` folder (database `siow.db` and `files\` uploads). Certificate and
  private key files stay at the paths you configured and are never copied or deleted by an upgrade.
- **Siow Client:** `%APPDATA%\com.siow.client\settings.json` (saved session, saved server choice, and
  preferences), plus the local diagnostic log `client.log`.

Siow Host and Siow Client are separate products and upgrade independently. Back up your data folder
before a major upgrade; applying a newer Host installer over an older installation preserves existing
accounts, password hashes, messages, uploads, invitations, and sessions.

### Upgrading from an older configuration

The database schema, accounts, Argon2 password hashes, sessions, invitations, messages, and files
are **unchanged** — nothing is recreated or lost. Two security migrations happen automatically on
first start:

1. **Old host configuration without certificates:** if the saved host configuration listened on all
   interfaces (`0.0.0.0`) without a certificate/key, Siow moves *Listen on* to **127.0.0.1**
   (`This computer only`) so the server is never exposed in plaintext. To host for friends again,
   open **Host Dashboard → Server configuration**, add the certificate and private key file paths,
   save, stop and start the server, then switch *Listen on* back to all interfaces.
2. **Old remote `http://` endpoints and sessions:** stored remote `http://` server addresses are
   rewritten to `https://` on the same host and port when loaded, and are never contacted over
   plaintext. Existing custom endpoints, other ports/paths, and loopback development addresses are
   left unchanged; no saved server is ever redirected to a different or default server. A legacy
   value containing embedded credentials is not rewritten and is rejected so it falls back to the
   address form. Any old endpoint must have HTTPS enabled on its server (with a valid certificate)
   before a client can connect again.

## 5. LAN and remote access (summary)

- **LAN without a public domain:** use a certificate whose SAN includes the LAN IP or hostname
  clients type (for example `192.168.1.20` or `siow.lan`) and allow the Siow TCP port through
  Windows Firewall on the Private profile. No router port forwarding is needed. A private CA can
  work for Windows clients if its root is installed in Windows' trust store, but **not** for the
  Android app, which trusts only the Android system store — for Android, use a publicly trusted
  certificate for a hostname that resolves to the LAN address, or an overlay network that issues
  one (see [Android Guide](ANDROID_GUIDE.md#3-certificates-and-lan-servers)). Full steps:
  [Network Guide — LAN setup](NETWORK_GUIDE.md#lan-setup-without-a-public-domain).
- **Remote internet:** requires a domain/public address, DNS, a valid trusted certificate, Windows
  Firewall, and router port forwarding (or a reverse proxy on 443). **NAT/CGNAT:** if your ISP uses
  CGNAT, port forwarding cannot work; use an overlay network with HTTPS or a reachable reverse
  proxy. **TURN:** Siow does not bundle or require TURN; voice/screen calls use direct WebRTC first,
  and TURN must be separately configured and reachable if direct connections fail. Full steps:
  [Network Guide — Remote self-hosting](NETWORK_GUIDE.md#remote-self-hosting-over-the-internet-own-domain--dns-requirements).

## 6. Uninstalling and your data

Uninstall **Siow Host** or **Siow Client** from **Settings → Apps → Installed apps** (or **Add or
remove programs**), or run `uninstall.exe` in the installation folder.

- Uninstalling removes the program files, shortcuts, and uninstall entry. It **does not delete user
  data by default**: `%APPDATA%\com.siow.host` and `%APPDATA%\com.siow.client` remain untouched, so
  messages, uploads, accounts, saved server choice, and settings survive a reinstall. Certificate
  and key files remain wherever you chose them.
- Deleting app data is strictly opt-in:
  - Silent uninstall removes data only with the explicit `/DELETEAPPDATA` switch:
    `uninstall.exe /S /DELETEAPPDATA`
  - In the interactive uninstaller, confirm the app-data deletion checkbox only if you really want
    to erase all messages, files, accounts, and settings.
- The uninstaller for one product never touches the other product's installation or data folder.

### Manual backup

Close Siow, then copy the data folder somewhere safe:

| Product | Copy this folder |
| --- | --- |
| Siow Host | `%APPDATA%\com.siow.host` (contains `settings.json`, `desktop.json`, and `server\` with `siow.db` and `files\`) |
| Siow Client | `%APPDATA%\com.siow.client\settings.json` (saves your login, saved server, and preferences; `client.log` is a diagnostic log) |

To restore, close Siow, copy the folder back to the same location, and start the app again. Certificate
and private key files are not stored inside the Host data folder; back them up separately at the
paths configured in `settings.json`. See [Security and Backup](SECURITY_BACKUP.md) for details.

## 7. Troubleshooting (short list)

- **Windows SmartScreen warning:** expected for unsigned installers; verify SHA-256 first.
- **Blank window or missing fonts:** ensure Microsoft Edge WebView2 Runtime is installed (the
  installer handles this on normal Windows 10/11 systems).
- **Siow Host will not start without certificates:** add PEM certificate and private key files in
  Host Setup / **Host Dashboard → Server configuration**, or choose *This computer only
  (127.0.0.1)* for local development/tests.
- **Siow Client/Android says it cannot reach the server:** check that the host started the server,
  the address and port are correct, the server certificate is trusted on this device, and that the
  address is reachable (LAN versus internet). There is no certificate bypass.
- **Friends outside your LAN cannot connect:** check Windows Firewall, router port forwarding, and
  CGNAT — see the [Network Guide](NETWORK_GUIDE.md).
- **Voice connects but no audio across restrictive networks:** direct WebRTC failed; configure a
  separately reachable TURN relay — see the [Network Guide](NETWORK_GUIDE.md#5-optional-self-hosted-turn-relay-coturn--not-required-for-direct-p2p).

For the full matrix, see [Troubleshooting](TROUBLESHOOTING.md).
