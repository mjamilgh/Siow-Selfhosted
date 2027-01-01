# Siow — Android Guide

Siow for Android is a native Kotlin/Jetpack Compose client that connects to any Siow server over
HTTPS/WSS. It has **no built-in default server**: on first launch you enter the address of the server
you want to join. The app contains no hosting or server-administration features — the server is
operated by someone running **Siow Host** (see the [Host Guide](HOST_GUIDE.md)).

- **Package:** `com.siow.mobile`
- **Requires:** Android 7.0 (API 24) or newer
- **Release files:** `Siow-Android-<version>.apk` (signed release APK; most users install this) and
  `Siow-Android-<version>.aab` (signed Android App Bundle for App Bundle stores).

## 1. Install

1. Download `Siow-Android-<version>.apk` (and `SHA256SUMS.txt`) from the release page. Verify the
   SHA-256 before installing, for example:

   ```powershell
   Get-FileHash .\Siow-Android-1.0.0.apk -Algorithm SHA256
   ```

   Compare it with the value in `SHA256SUMS.txt`.
2. Copy the APK to your device (or use `adb install Siow-Android-1.0.0.apk`). When installing from a
   file manager or browser, Android asks you to allow installing unknown apps for that app — allow it
   only for this install, then open **Siow**.
3. **Updates:** Android only installs an update signed with the same release key as the installed
   app. Updates from this project's release page keep your accounts and settings. If you previously
   installed a debug or differently signed build, uninstall it first (this clears its local data).

The Android App Bundle (`Siow-Android-<version>.aab`) is for distribution through Play-style stores;
it is not directly installable on a phone. Store distribution must be signed with the same release
key if it is meant to update an APK installed from the release page.

The interface starts in Persian (right-to-left). Use the language switch on the connect screen or in
**Settings** to change to English.

## 2. Connect to a server

### First launch — enter your server address

1. The connect screen shows a **Server address** field and a **Check server** button. Enter the HTTPS
   address your host gave you, for example:
   - `https://chat.example.com:8787` (internet domain)
   - `https://192.168.1.20:8787` or `https://siow.lan:8787` (same local network / LAN; the
     certificate must include that IP/hostname and be trusted by the device)
   - A scheme-less address such as `chat.example.com:8787` is treated as `https://`.
   - Plain `http://` is accepted **only** for loopback development/test servers
     (`localhost` / `127.0.0.1`). Remote and LAN servers must use `https://`. The app rejects plain
     HTTP for anything else and has no certificate bypass.
2. Press **Check server**. The app performs an HTTPS health check and validates the certificate
   against the Android system trust store with hostname/IP matching. If it succeeds, the form shows
   the server name and member count and signs you in / lets you register. The address is saved only
   after a successful check (or successful sign-in/registration).
3. **Register with an invitation:** open **Create account**, paste the invitation link or enter the
   8-character single-use code from the host, choose a display name, a username (3–24 characters:
   letters, digits, `.`, `_`, `-`) and a password (at least 8 characters), then **Create account**.
   Invitations made for a different server are rejected with a clear message.
4. **Sign in:** open **Sign in**, enter your username and password, then **Sign in**. Your session is
   kept on the device so later launches restore you automatically.
5. **Later launches:** the app connects only to your **saved server** and restores your session. If
   the server is temporarily unreachable it shows a waiting/retry card and keeps retrying
   automatically; **Retry now** tries immediately. If the server rejects the saved session you are
   returned to the sign-in form for the same saved server.

### Optional build-time prefill (never a hidden default)

A packager can build an APK with a suggested address:

```powershell
.\gradlew.bat :app:assembleRelease -PsiowServerUrl=https://chat.example.com:8787
# or set the SIOW_SERVER_URL environment variable before building
```

The value only appears prefilled in the editable **Server address** form with the note *This address
was suggested by this build. You can change it.* It is **not contacted on launch** and is not saved
unless a server check succeeds. A saved user choice always wins, and public release builds ship with
no prefill. Invalid or plaintext remote prefills are ignored.

### Change or disconnect from the server

- **Change server** is in **Profile** (the account/profile screen). It asks for confirmation, signs
  out on the server, clears the saved session **and** the saved server address, and returns to the
  connect screen for a new address.
- **Sign out** clears the saved session but keeps the saved server address, so you can sign in again
  to the same server.
- The saved server address is shown in the connection/profile diagnostics.

## 3. Certificates and LAN servers

Siow for Android enforces HTTPS for every remote/LAN server and validates certificates using the
**Android system trust store**, with hostname/IP matching. Plain HTTP is forbidden by the app's
network security configuration except for `localhost` / `127.0.0.1` development servers. There is no
"ignore certificate" or "continue anyway" option.

- **Publicly trusted certificates** (for example Let's Encrypt) work out of the box on any Android
  device as long as the certificate is valid for the exact hostname or IP address you type.
- **Private CA on a LAN:** the shipped app's network security configuration trusts only **system**
  trust anchors (`<certificates src="system" />`). A CA certificate you install through
  **Settings → Security → Install a certificate → CA certificate** is a *user* CA and is **not**
  trusted by the app. To use a private CA with the shipped app, the CA must be installed in the
  device's system trust store (for example through enterprise MDM / device-owner provisioning, or an
  OEM/system setting that installs it as a system CA). Otherwise:
  - use a publicly trusted certificate for a hostname you control that resolves to the LAN IP
    (for example through router DNS or a hosts entry), or
  - use an overlay network that issues a publicly trusted certificate (for example Tailscale HTTPS),
    or
  - build your own APK with a network security configuration that explicitly trusts your CA's
    certificate (advanced; never disable validation or enable cleartext for remote hosts).
- **Certificate requirements on the host side:** valid dates, a SAN containing the exact hostname or
  IP address used in the app, a matching private key, and a chain the device trusts. See the
  [Network Guide — LAN setup](NETWORK_GUIDE.md#lan-setup-without-a-public-domain) and the
  [Host Guide](HOST_GUIDE.md).
- **Over the internet:** the server needs a domain/public address with DNS, a valid trusted
  certificate, Windows Firewall allowing the Siow TCP port, and router port forwarding — or an
  overlay/reverse proxy. **CGNAT** blocks classic port forwarding; use an HTTPS overlay network or a
  reachable reverse proxy. Siow never changes firewall or router settings automatically.
- **TURN:** voice and screen sharing use direct WebRTC P2P first. If direct media fails on
  restrictive networks, a TURN relay must be **separately configured and reachable** (for example
  coturn on infrastructure you operate, with its own reachable ports/certificate); Siow does not
  bundle or automatically deploy TURN. Participants configure TURN in the app's voice/network
  settings. See the [Network Guide — Optional TURN relay](NETWORK_GUIDE.md#5-optional-self-hosted-turn-relay-coturn--not-required-for-direct-p2p).

## 4. Permissions and privacy

The app requests only what its features need:

- **Internet / network state** — connect to your server.
- **Microphone** — voice calls and voice channels (only while used; the app shows the system
  microphone indicator). Voice calls use a foreground service while connected.
- **Bluetooth** — optional audio routing to Bluetooth headsets.
- **Notifications** — message notifications (Android 13+ prompts).
- **Storage (Android 9 and older only)** — saving/sharing downloaded attachments.

Microphone permission is requested when you first use voice. Denying optional permissions leaves
text chat and other features usable. Chat messages and files are stored on the host server and are
readable by the host; TLS protects them in transit, not from the server operator. Voice and screen
media use WebRTC DTLS-SRTP encryption between participants.

The app stores your saved server address, session token, preferences and profile cache in its private
app storage. Android's system backup may include app preferences depending on the device's backup
settings; sign out or use **Change server** before handing the device to someone else.

## 5. Troubleshooting

| Symptom | What to check |
| --- | --- |
| **Server not reachable** / certificate error | Confirm the address and port, that the host server is running, and that the device has a network path to the host (same Wi-Fi for LAN addresses). For LAN, confirm the certificate SAN contains the exact IP/hostname you typed and that its CA is trusted by Android's **system** store. |
| **Use https:// for remote servers** | Remote and LAN addresses must be HTTPS. Enter `https://host:port`; plain `http://` is only for localhost development. |
| Address rejected as invalid | Check for typos, spaces, a path, or embedded `user:pass@`; enter `https://host[:port]`. |
| App waits forever on launch / keeps retrying | The saved server may be offline or no longer reachable. Press **Retry now**, check the host, or use **Change server** in Profile to choose another server. |
| Invitation rejected | Codes are single-use and expire/revoke; ask the host for a new code. An invitation from a different server is rejected. |
| Cannot join voice / no audio | Grant microphone permission, check the device volume and output route, and try a network where direct WebRTC works. On restrictive networks a separately configured reachable TURN relay may be required. |
| Voice / screen badge shows encryption unverified | Wait for DTLS-SRTP negotiation; if it persists, leave and rejoin the call and allow UDP (or TURN over TLS) through the network. |
| No notifications | Allow notifications for Siow in Android settings and check the in-app notification preferences. |

See [Troubleshooting](TROUBLESHOOTING.md) for the full cross-platform matrix.

## 6. Building from source (developers)

```powershell
cd android
$env:JAVA_HOME = 'C:\path\to\jdk17'
.\gradlew.bat :app:testDebugUnitTest --rerun-tasks --console=plain
.\gradlew.bat :app:assembleDebug
.\gradlew.bat :app:assembleRelease    # signed APK when keystore.properties exists
.\gradlew.bat :app:bundleRelease      # signed AAB
```

Copy `android/keystore.properties.example` to `android/keystore.properties` and point it at your own
release keystore (or provide the signing values through CI secrets). Never commit the properties file
or the keystore. To verify a built release:

```powershell
apksigner verify --verbose app\build\outputs\apk\release\app-release.apk
jarsigner -verify app\build\outputs\bundle\release\app-release.aab
```

The release workflow signs the APK and AAB with the project's release keystore secrets and verifies
both before publishing. Debug builds are for development only and are not release artifacts.

## 7. Not covered by automated verification here

Physical-device testing, Android 7–13/OEM variants, real two-party voice/screen calls, real-network
CGNAT/strict-firewall behavior and live TURN relay tests are not automated in this repository's local
verification. Test them on your own devices and networks before relying on them.
