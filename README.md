# Siow

[![CI](https://github.com/mjamilgh/Siow-Selfhosted/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/mjamilgh/Siow-Selfhosted/actions/workflows/ci.yml)
[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/mjamilgh/Siow-Selfhosted?display_name=tag)](https://github.com/mjamilgh/Siow-Selfhosted/releases)

Siow is a self-hosted real-time messaging platform for small private groups, with Windows Host and
Client applications and a native Android client. One person runs **Siow Host** on their own Windows
computer or server; friends join with **Siow Client** for Windows or **Siow for Android**. Every Host
installation is independent and stores its own database, uploads, configuration, and TLS certificate
paths. No cloud account, managed service, or paid provider is required.

The interface ships in Persian (RTL) by default and can be switched to English at any time.

## Features

- **Self-hosted Host and Client** — one shared codebase produces a Host app with the embedded server
  runtime, Host Dashboard, first-run setup, invitations, network/TLS diagnostics, and full client
  features, plus a client-only Windows app with hosting features compiled out.
- **Real-time text chat** — WebSocket delivery, persistent SQLite history, replies, reactions,
  mentions, typing indicators, search, pins, custom emoji, and optional GIF support.
- **Small-group social features** — friends, direct messages, profiles, roles, badges, channel
  permissions, blocking, and invitations.
- **Voice and screen sharing** — peer-to-peer WebRTC audio with DTLS-SRTP, speaking indicators,
  shared mute/deafen state, one screen share at a time, and per-user quality settings.
- **File sharing** — image and file uploads with progress, downloads, and desktop media previews.
- **Siow Music bot** — an optional server-hosted WebRTC audio participant driven by slash commands
  with public-domain/Creative Commons catalog discovery.
- **Security by default** — HTTPS/WSS with OS trust-store certificate validation, Argon2 password
  hashing, revocable sessions, rate limiting, no hidden server default, and no plaintext fallback for
  remote or LAN hosts.
- **Resilient connectivity** — live latency checks, automatic reconnect with backoff, adaptive
  transport fallback, and sanitized Connection Intelligence diagnostics.
- **Localization** — Persian (RTL) and English on every client.

## Screenshots

No reviewed screenshots are included in this release. UI captures can contain server addresses,
invitation codes, or personal messages, so screenshots will only be added after a privacy review.

## Supported platforms

| Platform | Application | Packaging |
| --- | --- | --- |
| Windows 10/11 x64 | **Siow Host** (server runtime + Host Dashboard + client) | Per-user NSIS installer |
| Windows 10/11 x64 | **Siow Host standalone server** (optional headless runtime) | Standalone executable |
| Windows 10/11 x64 | **Siow Client** (connect to an existing server) | Per-user NSIS installer |
| Android 7.0+ (API 24+) | **Siow for Android** | APK for direct installation; AAB for bundle stores |

macOS, Linux desktop, and iOS clients are not part of this release.

## Architecture overview

| Area | Location | Description |
| --- | --- | --- |
| Desktop and web UI | `src/` | React + TypeScript frontend with shared chat, voice, settings, and onboarding UI. Vite compiles the Host and Client editions separately. |
| Rust/Tauri application and server | `src-tauri/` | Tauri desktop shell, host commands, and the embedded Rust server (Axum, Tokio, rustls, SQLite). The `host-edition` Cargo feature includes the server runtime and Host Dashboard; the client build omits them at compile time. |
| Android client | `android/` | Native Kotlin + Jetpack Compose client speaking the same HTTPS/WSS protocol. |
| Shared protocol | `src/lib/`, `src-tauri/src/server/`, `android/app/src/main/java/` | REST API, WebSocket events, WebRTC signaling, invitations, and server configuration validation. |
| Tests and tooling | `e2e/`, `src-tauri/tests/`, `android/app/src/test/`, `scripts/release/` | Unit tests, browser E2E, Rust integration tests, Android JVM tests, and version-consistency verification. |
| Documentation | `docs/` | Installation, hosting, client, Android, networking, security, and release guides. |

All editions run independently: a Host never connects to a developer-operated server, and public
Client/Android builds contain no baked-in server endpoint. Users enter the HTTPS address of the
server they want to join.

## Release downloads

Release assets are published on the
[GitHub Releases page](https://github.com/mjamilgh/Siow-Selfhosted/releases) together with
`SHA256SUMS.txt`, `manifest.json`, and `release-notes.md`.

### v1.0.0 assets

| Product | Asset |
| --- | --- |
| Siow Host for Windows x64 | `Siow-Host-Setup-x64-1.0.0.exe` |
| Siow Host standalone server | `Siow-Host-Server-1.0.0-x64.exe` |
| Siow Client for Windows x64 | `Siow-Client-Setup-x64-1.0.0.exe` |
| Siow for Android | `Siow-Android-1.0.0.apk` |
| Siow for Android App Bundle | `Siow-Android-1.0.0.aab` |

Verify every download against `SHA256SUMS.txt` before running it:

```powershell
Get-FileHash .\Siow-Host-Setup-x64-1.0.0.exe -Algorithm SHA256
Get-FileHash .\Siow-Host-Server-1.0.0-x64.exe -Algorithm SHA256
Get-FileHash .\Siow-Client-Setup-x64-1.0.0.exe -Algorithm SHA256
Get-FileHash .\Siow-Android-1.0.0.apk -Algorithm SHA256
Get-FileHash .\Siow-Android-1.0.0.aab -Algorithm SHA256
```

On Linux or macOS, download the assets and `SHA256SUMS.txt` into one folder and run
`sha256sum -c SHA256SUMS.txt`.

**Signing status:** Windows installers and the standalone server executable are currently
Authenticode-unsigned (`NotSigned`), so SmartScreen may show an unknown-publisher warning after the
hash matches. The Android APK and AAB are signed with a self-signed release certificate
(`CN=Siow Mobile`), not a publicly trusted publisher certificate. The release notes and
`manifest.json` record the certificate SHA-256 and verification details.

## Windows installation

1. Download and verify the Windows installer.
2. Run the installer. Both products install per user (no administrator rights required; defaults to
   `%LOCALAPPDATA%\Siow Host` or `%LOCALAPPDATA%\Siow Client`) and include the WebView2 bootstrapper.
3. Start the app from the Start Menu.

- **Siow Host** opens the first-run setup flow where you create your own server name, owner account,
  port, listen address, member limit, attachment limit, and optional TLS certificate/key paths. It
  creates an independent database under `%APPDATA%\com.siow.host` and includes a Host Dashboard for
  invitations, server control, diagnostics, and firewall-rule setup.
- **Siow Client** opens with an empty connection form and no default server. Enter the Host's HTTPS
  address, press **Check server**, then sign in or register with an invitation code. Later launches
  reconnect to the saved server; **Change server** is available on the connection screen and in
  Settings.

Uninstalling removes program files and shortcuts but keeps Host application data by default; data
deletion is strictly opt-in. Back up `%APPDATA%\com.siow.host` before upgrades or moves.

See the [Install Guide](docs/INSTALL_GUIDE.md), [Host Guide](docs/HOST_GUIDE.md), and
[Client Guide](docs/CLIENT_GUIDE.md).

## Android installation

1. Download `Siow-Android-1.0.0.apk` and verify its SHA-256 against `SHA256SUMS.txt`.
2. Allow installation from your browser or file manager when Android asks, then open the APK to
   install it (`adb install Siow-Android-1.0.0.apk` also works).
3. Open Siow, enter your server's HTTPS address, press **Check server**, and sign in or register with
   an invitation code. **Change server** is available in Profile.

The APK is a signed, R8-minified release build (`com.siow.mobile`, version `1.0.0`, version code `1`,
minimum Android 7.0 / API 24). Android validates server certificates against the system trust store
with no bypass; LAN servers using a private CA require that CA to be trusted on the device. The AAB
is signed with the same self-signed release key for bundle-store distribution.

See the [Android Guide](docs/ANDROID_GUIDE.md).

## Self-hosted server setup

1. Install and open **Siow Host**, choose **Host a server → Set up my server**.
2. Enter the server name, owner display name, username, and password (stored as a salted Argon2
   hash; there is no default account), port (default `8787`), listen address, maximum active members,
   and attachment limit.
3. For any non-loopback network interface, configure certificate and private-key PEM file paths.
   **HTTPS is mandatory** for network-reachable servers; Siow rejects plaintext startup on non-loopback
   interfaces and clients offer no certificate bypass. Plain HTTP is accepted only for loopback
   development and tests.
4. Click **Create & start server**. Siow creates `%APPDATA%\com.siow.host\server\siow.db` and starts
   the embedded server.
5. Open **Host Dashboard → Invitation codes → New invite code** to create a single-use invitation for
   each friend. The dashboard also supports server start/stop, configuration changes, TLS/network
   diagnostics, opening the data folder, and optional firewall-rule creation after a UAC prompt.

The Host installer already includes the embedded server runtime (`siow-server.exe`). The standalone
`Siow-Host-Server-1.0.0-x64.exe` asset is the same headless server executable for advanced
deployments; see the [Host Guide](docs/HOST_GUIDE.md) for its command-line options.

## Network and connectivity requirements

- **LAN:** HTTPS/WSS is still required. Use a certificate whose Subject Alternative Name includes the
  LAN hostname or IP clients enter, and make sure its CA is trusted on every client device (a public
  CA, or a private CA installed in the device trust store).
- **Remote access:** requires a domain name or stable public address with DNS pointing at your
  connection, a valid certificate for that name, Windows Firewall allowing only the Siow TCP port,
  and router port forwarding to the Host computer (or a reverse proxy on port 443). Siow never changes
  firewall rules, port forwarding, DNS, or router settings automatically.
- **CGNAT / restrictive NAT:** if your ISP uses carrier-grade NAT or blocks inbound connections,
  classic port forwarding cannot work. Use an HTTPS overlay network or a reachable reverse proxy that
  you operate.
- **Voice and screen sharing:** WebRTC tries direct peer-to-peer media first. Siow does not bundle,
  require, or automatically deploy a TURN relay. If direct media fails on restrictive networks, a
  separately configured and reachable TURN relay is required and can be added in each client's voice
  settings.

The full [Network Guide](docs/NETWORK_GUIDE.md) covers DNS, firewall, port forwarding, reverse
proxies, certificates, CGNAT, and TURN. See also
[Connection Intelligence](docs/CONNECTION_INTELLIGENCE.md).

## Security and privacy limitations

- **Transport encryption, not end-to-end encryption:** chat messages, files, and signaling are
  encrypted in transit over HTTPS/WSS, but the Host can read stored messages and files. Voice and
  screen media use DTLS-SRTP peer-to-peer encryption.
- **Self-hosted trust:** the person operating the Host controls the server, database, and uploaded
  files. Use a strong owner password, protect TLS private keys, restrict access to
  `%APPDATA%\com.siow.host`, and keep offline backups.
- **No hidden defaults or bundled secrets:** fresh Host installs have no preconfigured server,
  account, database, certificate, or key. Public Client and Android builds start with no server
  address and never contact a prefilled suggestion automatically.
- **Signing disclosures:** Windows binaries are not Authenticode-signed; Android release builds use a
  self-signed certificate. Always verify downloaded artifacts against `SHA256SUMS.txt`.
- **Vulnerability reporting:** please follow [SECURITY.md](SECURITY.md) and do not open a public issue
  containing exploit details, credentials, or personal data.

See [Security and Backup](docs/SECURITY_BACKUP.md) for the full security and backup model.

## Build from source

### Prerequisites

- Windows 10/11 x64 with Visual Studio C++ Build Tools and the WebView2 runtime
- Rust stable with the MSVC toolchain
- Node.js 24+ and npm (the unit tests use Node's TypeScript type stripping)
- JDK 17 and Android SDK 35 for the Android client

### Windows desktop and server

```powershell
npm ci
npm run typecheck

# Host frontend build
npm run build

# Client edition frontend build
npm run build:client

# Windows installers and standalone server (with path remapping for release builds)
$env:RUSTFLAGS = "--remap-path-prefix=$env:USERPROFILE=build --remap-path-prefix=$PWD=src"
npm run build:installer:host
npm run build:installer:client
cargo build --release --manifest-path src-tauri/Cargo.toml --features host-edition --bin siow-server
```

The Host build uses `src-tauri/tauri.server.conf.json` (`host-edition` feature, `com.siow.host`) and
includes the embedded server runtime and Host Dashboard. The Client build uses
`src-tauri/tauri.client.conf.json` (`com.siow.client`) and compiles out the server, host commands,
Host Dashboard, and host strings. Both are produced from the same source tree.

### Android

```powershell
cd android
.\gradlew.bat :app:testDebugUnitTest --rerun-tasks --console=plain
.\gradlew.bat :app:assembleRelease :app:bundleRelease --console=plain
```

Copy `android/keystore.properties.example` to `android/keystore.properties` and point it at your own
release keystore to sign release builds. Never commit the properties file, keystore, or passwords.
Release builds without a keystore configuration are unsigned.

### Optional endpoint prefill

Public release assets are built with no server prefill. For a private build, an operator may set an
editable first-run suggestion using `VITE_SIOW_SERVER_URL` (Windows Client), `SIOW_CLIENT_ENDPOINT`
or `endpoint.txt` (Windows Client runtime), or `-PsiowServerUrl=...` / `SIOW_SERVER_URL` (Android). A
prefill is only a suggestion in the editable form: it is never contacted automatically and never
overrides a saved server choice. Host builds ignore endpoint prefill variables.

See the [Network Guide](docs/NETWORK_GUIDE.md) and [Releasing Guide](docs/RELEASING.md).

## Testing

Run the checks from the repository root unless noted:

```powershell
npm run typecheck

node e2e/ati.unit.mjs
node e2e/connection-intel.unit.mjs
node e2e/download.unit.mjs
node e2e/ping.unit.mjs
node e2e/quality.unit.mjs
node e2e/security.unit.mjs
node e2e/social.unit.mjs

npm run build:client
node e2e/client.e2e.mjs

cargo test --manifest-path src-tauri/Cargo.toml --features host-edition
cargo test --manifest-path src-tauri/Cargo.toml --lib

cd android
.\gradlew.bat :app:testDebugUnitTest --rerun-tasks --console=plain
```

The browser E2E (`e2e/client.e2e.mjs`) runs a real headless server against the built Client frontend
and requires a Chromium executable usable by `playwright-core`; see `e2e/lib.mjs` for browser
discovery. The destructive `e2e/installer.e2e.mjs` installs/uninstalls both Windows products and
deletes Siow app-data folders for the current Windows profile — run it only in a clean disposable
Windows VM or Windows Sandbox, never on a machine with a real Siow installation or data.
`e2e/live-endpoint.mjs <host[:port]>` is a read-only check of a live HTTPS endpoint and requires an
explicit target argument.

The GitHub Actions [CI workflow](.github/workflows/ci.yml) runs the frontend type-check, unit tests,
client build, Rust test suites, Android JVM tests, and version consistency checks.

## Release process

See [Releasing Guide](docs/RELEASING.md) for versioning, the manual `workflow_dispatch` release
workflow, signing-secret setup, checksum verification, and security rules. Release assets are kept
out of Git history.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request, and
follow [SECURITY.md](SECURITY.md) for security reports. Do not commit credentials, signing material,
personal endpoints, local machine paths, logs, session transcripts, or build artifacts.

## License

Siow is licensed under the **GNU Affero General Public License v3.0 only** (`AGPL-3.0-only`). See
[LICENSE](LICENSE). Third-party components retain their own licenses; for example, bundled Vazirmatn
font license information is included under `android/app/src/main/assets/licenses/`.
