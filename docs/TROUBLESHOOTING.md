# Troubleshooting

This page collects common problems across **Siow Host**, **Siow Client** and **Siow for Android**.
For step-by-step setup see the [Host Guide](HOST_GUIDE.md), [Client Guide](CLIENT_GUIDE.md),
[Android Guide](ANDROID_GUIDE.md), and [Network Guide](NETWORK_GUIDE.md).

## 1. Installation and startup

| Symptom | Cause / fix |
| --- | --- |
| Windows SmartScreen shows "unknown publisher" | The Windows installers are not Authenticode-signed. Verify the installer's SHA-256 against `SHA256SUMS.txt`; only choose *More info → Run anyway* after it matches. |
| Blank window or missing UI after launching | Install or repair **Microsoft Edge WebView2 Runtime** (included with the installer on most systems). Restart the app. |
| "Siow Host" and "Siow Client" both installed | Expected: they are separate products with separate folders, shortcuts and app data (`com.siow.host` vs `com.siow.client`). |
| Upgrading lost messages/accounts? | It should not: upgrades keep `%APPDATA%\com.siow.host`. If data is missing, check that you are running the same Windows user account and that `%APPDATA%\com.siow.host\server\siow.db` exists. Restore from backup if needed. |
| Uninstall left data behind | By design: data is kept unless you opt in to deletion (`/DELETEAPPDATA` or the uninstaller checkbox). See [Security and Backup](SECURITY_BACKUP.md). |

## 2. Host setup and TLS

| Symptom | Cause / fix |
| --- | --- |
| Host refuses to start on all interfaces | HTTPS is mandatory for non-loopback binds. Add valid certificate and private key PEM paths in Host Setup or **Host Dashboard → Server configuration**. There is no plaintext fallback; use *This computer only (127.0.0.1)* only for local development/tests. |
| "Certificate is expired / not yet valid / has no subjectAltName / key mismatch" | Obtain or renew a valid certificate for the address clients use; ensure the SAN includes the exact hostname or IP; confirm the private key matches the certificate; ensure the key is an unencrypted PEM key (PKCS#1, PKCS#8 or SEC1). |
| Host setup rejects plain HTTP | Only loopback (`127.0.0.1` / `localhost` / `::1`) can run plaintext, and only with the explicit acknowledgement checkbox. |
| Host Dashboard says **Plain HTTP on 127.0.0.1 only** | Switch *Listen on* to all interfaces and configure certificate/key files, then stop and start the server. |
| Certificate file renewed but clients still see the old one | Siow hot-reloads every 30 seconds from the same paths. Check **Host Dashboard → HTTPS / WSS transport** for a last reload error, or press **Reload certificates**. Ensure the renewed files replace the old ones at the same paths. |
| Host Dashboard probe says "TLS handshake works, but the chain only validates against itself" | The certificate is self-signed or from a private CA not trusted on client devices, or the full chain is incomplete. Use a publicly trusted certificate (e.g. Let's Encrypt). A private CA root installed on Windows clients can work there, but the Android app trusts only the Android system store, so it will still reject it. The probe only tests this computer; it does not prove external reachability. |

## 3. Client connection and saved server

| Symptom | Cause / fix |
| --- | --- |
| **Check server** fails with "Could not reach the server" | Check the address/port, that the host server is running, that you have a network path to it, and that its certificate is valid for that exact address and trusted on this device. Remote/LAN addresses must use `https://`. Error details are in `%APPDATA%\com.siow.client\client.log` (Windows) or the on-screen message (Android). |
| Saved server shows **Can't connect right now** on every launch | The server may be offline, moved, or its certificate changed. The client keeps retrying; press **Retry** or fix the server. Use **Change server** to move to another server — this clears the saved server and session. |
| Client ignores my new server / always shows an old one | A saved server choice always wins over any build/runtime prefill. Use **Change server** on the sign-in screen, unreachable card, or **Settings → General → Server address** (Windows) / **Profile** (Android). |
| Prefilled address is not what I want | The prefill (`VITE_SIOW_SERVER_URL`, `SIOW_CLIENT_ENDPOINT`, `endpoint.txt`, or Android `SIOW_SERVER_URL`) is only an editable suggestion. Type your own address and press **Check server**; it is never contacted automatically. |
| "Use https:// for remote servers" / plain HTTP rejected | Remote and LAN servers require HTTPS/WSS. Enter `https://host[:port]`. Plain `http://` is accepted only for loopback (`localhost` / `127.0.0.1`) development. |
| Certificate error / untrusted certificate on Windows | Ensure the certificate's SAN matches the address you typed and its issuing CA is in Windows' trusted root store (for a private CA, import the root via `certmgr.msc`). There is no bypass option. Restart Siow Client after installing a CA. |
| Certificate error on Android | The app trusts only the Android **system** trust store. A CA installed via *Install a certificate → CA certificate* (user store) is not trusted by the app. Use a publicly trusted certificate, install the CA as a system CA via device management, or use a custom build with a network security config. See [Android Guide](ANDROID_GUIDE.md#3-certificates-and-lan-servers). |
| Certificate error after switching from IP to hostname (or vice versa) | The certificate SAN must contain the exact address form you enter. IP and hostname are not interchangeable for TLS validation. |
| Invitation code rejected | Codes are single-use, may have been revoked, and must come from the same server. Ask the host for a new code. |
| "This server already has the maximum number of members" | The server reached its member limit (default 5). Ask the host to raise it in the Host Dashboard. |
| Login fails with wrong password or rate limit | Check capitalization; wait a minute after too many attempts. Passwords are case-sensitive. There is no remote password recovery — the host can manage accounts locally. |

## 4. LAN and remote reachability

| Symptom | Cause / fix |
| --- | --- |
| LAN devices cannot connect | Confirm the host is bound to all interfaces with TLS enabled, the Windows firewall rule for TCP `<port>` exists for the Private profile, and the LAN network profile is Private. Confirm the certificate SAN includes the exact LAN IP or hostname the client enters and its CA is trusted on the client. |
| LAN works, internet friends cannot connect | Check router port forwarding (external TCP `<port>` → host LAN IP `<port>`), firewall rule, and whether your ISP uses CGNAT. See [Network Guide](NETWORK_GUIDE.md). |
| Host Dashboard public IP differs from router WAN IP | You are behind **CGNAT** (or a double NAT); classic port forwarding cannot work. Use an HTTPS overlay network (Tailscale/ZeroTier) or a reachable reverse proxy. |
| Reverse proxy on 443 fails with WebSocket errors or upload failures | Enable WebSocket upgrade for `/ws`, long proxy timeouts, and `client_max_body_size` at least as large as Siow's attachment limit. If proxying to Siow's TLS listener, send the correct SNI (`chat.example.com`). |
| WebRTC voice/screen connects for some peers but not others | Direct P2P is blocked on restrictive networks. A TURN relay must be separately configured and reachable; configure its URL/credentials in **Settings → Voice & Network** on each participant's device. Siow does not deploy TURN automatically. See [Network Guide](NETWORK_GUIDE.md#5-optional-self-hosted-turn-relay-coturn--not-required-for-direct-p2p). |
| Music bot plays locally but remote members hear nothing | The bot peer currently uses host ICE candidates only; listeners behind NAT/firewall may need a network/TURN fix on the host side. |

## 5. Voice, screen sharing and files

| Symptom | Cause / fix |
| --- | --- |
| Microphone permission denied (Windows/Android) | Allow microphone access for Siow in OS settings and retry joining voice. |
| Voice connected but no audio | Check output device selection and volume, mute/deafen states, and Windows/Android audio routing (Bluetooth). On restrictive networks try a TURN relay. |
| Encryption badge shows **Verifying…** or **unverified** | Wait for DTLS-SRTP negotiation; if it persists, leave and rejoin, and allow UDP (or TURN over TLS) through the network. |
| Screen share button does nothing | Join a voice room first and ensure nobody else is sharing (one share at a time). |
| Upload fails | Check the file size against the host's attachment limit (default 100 MB), disk space on the host, and reverse-proxy body size limits. |
| Video won't play in the desktop app | The file codec may not be supported by the embedded engine; download/open it externally instead. |

## 6. Diagnostics and logs

- **Windows Client:** `%APPDATA%\com.siow.client\client.log` records connection, certificate and
  prefill diagnostics. It never contains passwords, session tokens, or private keys. **Settings →
  Connection Intelligence** shows active transports, health metrics, and allows exporting a
  sanitized report.
- **Siow Host:** the Host Dashboard shows server status, certificate diagnostics, reload status, LAN
  addresses, firewall rule presence, public IP / CGNAT hint, and listener checks. Logs do not contain
  private key material.
- **Android:** the connect screen and Profile diagnostics show the saved server, session/server
  details, and connection states; **Connection Intelligence** is available from Profile.

## 7. Known non-goals and limitations

- No macOS, Linux desktop, or iOS client is part of this release.
- Chat/files are not end-to-end encrypted; the server operator can read them.
- Windows installers are currently unsigned (verify SHA-256); Android release builds are signed with
  the project's release key.
- Remote reachability, public DNS/ACME, router port forwarding, CGNAT traversal, TURN, physical
  Android devices and two-party voice/screen media are environment-dependent and must be tested by
  the operator on real networks/devices.
