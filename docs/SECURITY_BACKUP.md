# Security, Backup and Recovery

This document describes Siow's security model, what is stored where, how to back up and restore each
component, and what remains the responsibility of the person hosting the server. It applies to **Siow
Host**, **Siow Client** and **Siow for Android**.

## 1. Security model

### Transport security

- **HTTPS and WSS on one TCP port** (default `8787`) protect sign-in, sessions, text messages, file
  uploads/downloads, heartbeat and call signaling in transit. The server uses rustls with TLS 1.3
  preferred and TLS 1.2 as the minimum; ALPN is limited to `http/1.1` and 0-RTT is disabled.
- **HTTPS is mandatory for any non-loopback listener.** Siow Host refuses to start on a network
  interface without a valid certificate and matching private key. Plain HTTP/WS is available only
  when listening on loopback (`127.0.0.1` / `localhost` / `::1`) for development and automated tests,
  with an explicit acknowledgement.
- **No client certificate bypass.** Siow Client and Siow for Android validate the server certificate
  against the operating system/device trust store (hostname/IP matching, validity dates), refuse
  redirects, and block any downgrade to plaintext. A certificate that does not match the address the
  user enters — or whose CA is not trusted — is rejected. The only exception is the Host app's own
  embedded window, which pins the exact active leaf certificate of its own loopback listener
  (`127.0.0.1:<port>`).
- **Network reachability is not automatic.** Siow never changes Windows Firewall rules, router port
  forwarding, DNS, VPN, or certificates on its own. The Host Dashboard can show a **Create firewall
  rule** button that requires a Windows UAC prompt; everything else is manual and documented in the
  [Network Guide](NETWORK_GUIDE.md).

### What is and is not end-to-end encrypted

- **Chat and files are not end-to-end encrypted.** TLS protects them on the network path, but the
  server decrypts and stores them. The host/operator can read stored messages and files.
- **Voice and screen-share media** are encrypted directly between participants with WebRTC
  **DTLS-SRTP** (audio/video are not relayed or decrypted by the Siow server). STUN helps peers find
  a direct path; a TURN relay only forwards already-encrypted packets and never sees media keys.
- **Music bot** audio is generated/fetched by the server and sent over a normal WebRTC peer connection
  to listeners; the server is an intentional participant in that media.
- **Local files are not encrypted at rest by Siow.** `%APPDATA%\com.siow.host` and
  `%APPDATA%\com.siow.client` (and Android app storage) are protected only by the operating-system
  account and device security. Use disk encryption and OS accounts appropriately.

### Accounts, secrets and data at rest

- Passwords are stored as salted **Argon2** hashes. Login and registration are rate-limited.
- Invitation codes are single-use; sessions use randomly generated tokens stored hashed on the server.
- A fresh Siow Host install contains **no owner account, server configuration, database, certificate,
  private key, token, domain, or public endpoint**. The owner account is created during first-run
  setup.
- TLS certificate and private key files are read **in place** at the paths you configure. They are
  never copied into the app data folder, logged, exposed through diagnostics, or sent to clients.
  Only the file paths are stored in `settings.json`.
- Optional service credentials (GIF provider key, Jamendo client ID, music plain-HTTP allowlist) stay
  in the host's `settings.json` and are never sent to clients.
- Android signing keystores and passwords are never committed to the repository. Local release builds
  keep `android/keystore.properties` and the keystore outside Git; CI uses repository secrets.
- Public release artifacts contain no personal server address, domain, account, token, certificate,
  database or local machine path.

### Remaining risks and operator responsibilities

- **Phishing / wrong server:** the first time a client connects to an address, certificate validation
  proves the connection is encrypted and that the certificate is trusted for that address; it does not
  prove the server operator is friendly. Only enter server addresses you received from someone you
  trust.
- **Host compromise:** anyone with access to the host computer, its Windows account, or
  `%APPDATA%\com.siow.host` can read the database and uploads. Protect the machine, use a strong owner
  password, restrict file permissions on the private key, and keep offline backups.
- **Private keys:** protect the certificate private key file (for example with `icacls` to restrict it
  to the account running Siow Host). The Host Dashboard reports broad ACLs as a warning.
- **NAT / CGNAT:** port forwarding cannot work behind CGNAT or when an ISP blocks inbound
  connections. Do not expose the server through arbitrary port-forwarding services or unencrypted
  tunnels; use an HTTPS overlay network or a reverse proxy you control. See
  [Network Guide](NETWORK_GUIDE.md).
- **TURN:** Siow does not bundle or automatically deploy a TURN relay. If you need one, it must be
  separately configured, reachable and maintained by you (for example coturn with its own
  certificate and firewall rules), and participants must enter its credentials. A TURN relay sees
  participants' IP addresses and TURN control credentials unless `turns:` (TLS) is used.
- **Unsigned Windows installers:** verify `SHA256SUMS.txt` before running an installer. For public
  distribution, sign the Windows installers with your own Authenticode certificate.
- **Android sideloading:** only install APKs from a source you trust and verify the SHA-256. Android
  only installs updates signed with the same key; keep your release keystore backed up safely.
- **No audit or warranty:** Siow is a small self-hosted project with no security certification or
  third-party audit. Evaluate it accordingly for your threat model.

## 2. Where data lives

| Component | Location | Contents |
| --- | --- | --- |
| **Siow Host** | `%APPDATA%\com.siow.host\` | `settings.json` (app preferences, saved host configuration, optional saved host session), `desktop.json`, and `server\` (`siow.db` SQLite database and `files\` uploads) |
| **Host certificate/key** | Paths you configured | PEM certificate/full chain and unencrypted PEM private key, read in place |
| **Host program files** | `%LOCALAPPDATA%\Siow Host\` | Executables, embedded frontend, `siow-server.exe`, uninstaller |
| **Siow Client** | `%APPDATA%\com.siow.client\` | `settings.json` (saved server address, saved session, preferences, quality settings), `client.log` (diagnostic log), optional `endpoint.txt` if an administrator created one |
| **Siow Client program files** | `%LOCALAPPDATA%\Siow Client\` | Executables, frontend, uninstaller |
| **Siow for Android** | App private storage (`/data/data/com.siow.mobile/...`) | Saved server address, session token, preferences, cached profile |
| **Android APK/AAB signing** | Your keystore + `android/keystore.properties` (never committed) | Release signing key and passwords |

Host and Client use separate folders and never read, migrate, or delete each other's data.

## 3. Backup

### Siow Host

1. Stop the server (use **Stop server** in the Host Dashboard, or exit Siow Host cleanly) so the
   SQLite database and uploads are consistent.
2. Copy the whole `%APPDATA%\com.siow.host` folder to a safe location (for example an encrypted
   external drive). This includes `settings.json`, `desktop.json` and `server\siow.db` plus
   `server\files\`.
3. Back up your TLS certificate and private key files **separately** from wherever you configured
   them (they are not stored in the app data folder). Keep the private key protected.
4. Back up any external ACME client configuration or renewal scripts.
5. Schedule regular backups; losing the database loses all accounts, messages, uploads and
   invitations.

### Siow Client

Close Siow Client and back up `%APPDATA%\com.siow.client\settings.json` (and optionally
`client.log`). Restoring `settings.json` restores the saved server address and session on that
computer. A session may still be rejected by the server if it was revoked or expired.

### Siow for Android

App data is backed up according to Android's system backup settings for the device/account. You can
always recover access by signing in again (or using **Change server** to point at a server) — ask the
host for a new invitation if you no longer have your password.

## 4. Restore and migration

### Restore Siow Host on the same or a new computer

1. Install Siow Host of the same or a newer version and close it completely.
2. Stop any running `siow-server.exe` / Siow Host process.
3. Copy the backed-up `%APPDATA%\com.siow.host` folder back to `%APPDATA%\com.siow.host` on the
   target account.
4. Put the certificate and private key files at the configured paths (or update the paths in the
   Host Dashboard configuration after starting).
5. Start Siow Host. If the server port, firewall rule, router forwarding, or DNS record changed,
   update them and tell members the new address (they can use **Change server**).
6. Test locally first, then from another device, and confirm existing accounts and messages appear.

### Restore Siow Client

Close Siow Client, copy `settings.json` back to `%APPDATA%\com.siow.client\`, and start the app. If
the saved server is unreachable, the app shows the retry/change-server card; use **Change server** to
point at a new address.

### Recovering from a bad configuration change

If a server configuration change (port, bind address, certificate paths) prevents startup or
connectivity, open **Host Dashboard → Server configuration** (or edit `settings.json` while Siow Host
is closed) to restore the previous values, then start the server again. Database upgrades are
additive and preserve accounts, messages and uploads.

## 5. Upgrades and uninstall data retention

- Installing a newer installer of the **same product** over an existing installation keeps all user
  data (Host database/uploads/config; Client saved server/session/preferences). Back up first anyway.
- Uninstalling removes program files, shortcuts and the uninstall entry. It does **not** delete
  `%APPDATA%\com.siow.host` or `%APPDATA%\com.siow.client` by default, so a reinstall keeps your
  data. Certificate and key files at your configured paths are never deleted.
- Deleting app data is opt-in: select the data-deletion checkbox in the interactive uninstaller, or
  run `uninstall.exe /S /DELETEAPPDATA` deliberately. This permanently erases accounts, messages,
  uploads and settings.
- Uninstalling one product never touches the other product's installation or data folder.

## 6. Incident checklist

If you suspect the host was compromised or a private key leaked:

1. Stop the server and disconnect it from the network if necessary.
2. Change the owner password and any other admin credentials, and revoke active sessions (sessions
   are server-side records the owner can revoke; there is no separate session-signing secret to
   rotate). If you cannot trust the current database, restore from a known-good backup instead.
3. Replace the TLS certificate and private key (new key pair) and revoke the old certificate if it
   was publicly trusted.
4. Review members, invitations, and channel permissions; remove unknown accounts.
5. Restore from a known-good backup into a clean installation if integrity is in doubt.
6. Tell members to use **Change server** if the server address or trust changes.

See [Host Guide](HOST_GUIDE.md) §6 and §9 for host-specific procedures.
