<div align="center">

# Siow

### Your own private space for chat, voice, and screen sharing — hosted by you, owned by you.

Siow is a self-hosted app for small private groups. One person runs the server on their own
Windows computer, and friends join from Windows or Android. There is no company in the middle:
no cloud account, no paid service, and no developer-operated server.

[![Latest release](https://img.shields.io/github/v/release/mjamilgh/Siow-Selfhosted?display_name=tag&label=release)](https://github.com/mjamilgh/Siow-Selfhosted/releases/latest)
[![CI](https://github.com/mjamilgh/Siow-Selfhosted/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/mjamilgh/Siow-Selfhosted/actions/workflows/ci.yml)
[![License: AGPL-3.0-only](https://img.shields.io/badge/license-AGPL--3.0--only-blue.svg)](LICENSE)
[![Platforms](https://img.shields.io/badge/platforms-Windows%20%7C%20Android-2ea44f.svg)](#download)
[![Self-hosted](https://img.shields.io/badge/self--hosted-no%20cloud%20account-7c5cff.svg)](#how-it-works)

**[⬇️ Download Siow v1.0.0](https://github.com/mjamilgh/Siow-Selfhosted/releases/tag/v1.0.0)** ·
[Host guide](docs/HOST_GUIDE.md) ·
[Client guide](docs/CLIENT_GUIDE.md) ·
[Android guide](docs/ANDROID_GUIDE.md) ·
[Network guide](docs/NETWORK_GUIDE.md)

🌐 **English** · [فارسی](README.fa.md)

<img src="docs/assets/siow-client-welcome.png" alt="Siow Client welcome screen" width="860">

<sub>Siow Client on Windows — sign in to your group's server, or register with an invitation code from the host. Interface in Persian (RTL) by default, switchable to English at any time.</sub>

</div>

---

## What is Siow?

Think of Siow as a small, private clubhouse for your group — except the clubhouse lives on a
computer you control, not on someone else's cloud.

- 🏠 **You run the server.** Siow Host turns a Windows PC into your group's own server, with its
  own accounts, database, files, and settings. Every installation is completely independent.
- 🔑 **Invite-only by design.** Nobody can join unless the host creates a single-use invitation
  code for them. There is no public sign-up and no hidden default server.
- 💬 **Everything a small group needs.** Text chat, voice channels, screen sharing, file sharing,
  friends and direct messages — in one app.
- 🌍 **Persian first, English included.** The interface ships in Persian (RTL) by default and can
  be switched to English on every client.

> [!NOTE]
> Siow is built for **small, trusted groups** — friends, family, a study group, a small team.
> It is not trying to replace large public platforms, and that is exactly the point.

## How it works

```mermaid
flowchart LR
    subgraph host["🏠 Your Windows PC"]
        H["Siow Host<br/>server + dashboard + client"]
    end
    F1["💻 Friend<br/>Siow Client (Windows)"]
    F2["📱 Friend<br/>Siow for Android"]
    F3["💻 Friend<br/>Siow Client (Windows)"]
    F1 -->|"HTTPS / WSS + WebRTC"| H
    F2 -->|"HTTPS / WSS + WebRTC"| H
    F3 -->|"HTTPS / WSS + WebRTC"| H
```

1. **The host** installs Siow Host, creates the server and the owner account, and sends each
   friend a single-use invitation code.
2. **Friends** install Siow Client (Windows) or Siow for Android, enter the server's HTTPS
   address, and register with their invitation code.
3. **That's it.** Messages, files, and accounts live on the host's machine. Voice and screen
   sharing travel peer-to-peer between participants — the optional music bot is the exception: it
   joins the call from the host machine, like another participant sitting there.

## Features

| | |
| --- | --- |
| 💬 **Real-time chat** | WebSocket delivery, persistent history, replies, reactions, mentions, typing indicators, search, pins, custom emoji, and optional GIF support. |
| 🎙️ **Voice & screen sharing** | Peer-to-peer WebRTC audio with DTLS-SRTP encryption, speaking indicators, shared mute/deafen state, one screen share at a time, and per-user quality settings. |
| 👥 **Small-group social** | Friends, direct messages, profiles, roles, badges, channel permissions, blocking, and invitations. |
| 📁 **File sharing** | Image and file uploads with progress, downloads, and desktop media previews. |
| 🎵 **Siow Music bot** | An optional server-hosted music participant driven by slash commands, with public-domain / Creative Commons catalog discovery. |
| 🔒 **Security by default** | HTTPS/WSS with operating-system certificate validation, Argon2 password hashing, revocable sessions, rate limiting, and no plaintext fallback for network servers. |
| 📶 **Resilient connectivity** | Live latency checks, automatic reconnect with backoff, adaptive transport fallback, and friendly connection diagnostics. |
| 🌍 **Two languages** | Persian (RTL) and English on Windows and Android. |

## Download

Not sure which file you need? This table is the whole decision:

| You want to… | Download | Platform |
| --- | --- | --- |
| 🏠 **Create your own server** (and use it as a client too) | **[Siow Host](https://github.com/mjamilgh/Siow-Selfhosted/releases/download/v1.0.0/Siow-Host-Setup-x64-1.0.0.exe)** | Windows 10/11 x64 |
| 💻 **Join a friend's server** from your computer | **[Siow Client](https://github.com/mjamilgh/Siow-Selfhosted/releases/download/v1.0.0/Siow-Client-Setup-x64-1.0.0.exe)** | Windows 10/11 x64 |
| 📱 **Join a friend's server** from your phone | **[Siow for Android](https://github.com/mjamilgh/Siow-Selfhosted/releases/download/v1.0.0/Siow-Android-1.0.0.apk)** | Android 7.0+ |
| 🖥️ Run a **headless server** (advanced) | [Siow Host standalone server](https://github.com/mjamilgh/Siow-Selfhosted/releases/download/v1.0.0/Siow-Host-Server-1.0.0-x64.exe) | Windows 10/11 x64 |

All files, checksums (`SHA256SUMS.txt`), and full release notes are on the
**[v1.0.0 release page](https://github.com/mjamilgh/Siow-Selfhosted/releases/tag/v1.0.0)**.
An Android App Bundle (`.aab`) for bundle stores is published there too.

> [!IMPORTANT]
> **Verify your download before running it.** Compare its SHA-256 with `SHA256SUMS.txt` from the
> release page:
>
> ```powershell
> Get-FileHash .\Siow-Host-Setup-x64-1.0.0.exe -Algorithm SHA256
> ```
>
> Windows installers are currently **unsigned**, so SmartScreen may show an "unknown publisher"
> warning — continue only after the hash matches. The Android build uses a self-signed release
> certificate. Details are disclosed in the release notes.

macOS, Linux desktop, and iOS clients are not part of this release.

## Quick start

### 🏠 Host your own server

The setup itself is short. The part that takes planning is the TLS certificate (see the note
below), so have that ready first if friends will connect over the network.

1. Install **Siow Host** — it installs per user, no administrator rights needed.
2. Open it and choose **Host a server → Set up my server**. Pick a server name, create your owner
   account, and choose a port (default `8787`) and member limit (default `5`).
3. Click **Create & start server**. Siow creates its own independent data folder and database.
4. Open **Host Dashboard → Invitation codes → New invite code** and send one code to each friend.

> [!IMPORTANT]
> **HTTPS is mandatory** for any server reachable over the network — on the internet or on your
> LAN. You will need a TLS certificate and private key (PEM files) for the address your friends
> connect to. Plain HTTP is accepted only for loopback development and tests, and clients never
> offer a certificate bypass. The [Network Guide](docs/NETWORK_GUIDE.md) walks through
> certificates, DNS, firewall, port forwarding, CGNAT, and TURN step by step.

Full walkthrough: **[Install Guide](docs/INSTALL_GUIDE.md)** · **[Host Guide](docs/HOST_GUIDE.md)**

### 💻📱 Join a friend's server

1. Install **Siow Client** (Windows) or **Siow for Android**.
2. Enter the HTTPS address your host gave you and press **Check server**.
3. Sign in, or choose **Register with invite** and enter your invitation code.

Later launches reconnect to your saved server automatically. There is no hidden default server:
for chat, files, and sign-in the app connects to the server address you entered. A few optional
features can contact third-party services — they are listed under
[Privacy & security](#privacy--security-honestly) below.

Full walkthrough: **[Client Guide](docs/CLIENT_GUIDE.md)** · **[Android Guide](docs/ANDROID_GUIDE.md)**

## Privacy & security, honestly

Siow is designed so that your group's data stays with your group — and it is equally important to
be clear about what that means:

- ✅ **No cloud account and no developer server.** A Host never connects to a server operated by
  the developer, and public Client/Android builds contain no baked-in endpoint.
- ✅ **Encrypted in transit.** Chat, files, and signaling travel over HTTPS/WSS; voice and screen
  media use DTLS-SRTP peer-to-peer encryption.
- ⚠️ **Not end-to-end encrypted.** Because the server stores messages and files, the person
  operating the Host can read them. Only join servers whose host you trust — and if you host,
  protect your machine, use a strong owner password, and keep offline backups.
- ✅ **No hidden defaults.** Fresh installs have no preconfigured account, database, certificate,
  or key. You create everything yourself.
- ℹ️ **Optional third-party services.** Basic chat needs none of these, but you should know they
  exist:
  - **Voice NAT traversal:** by default, clients use Google's public STUN servers
    (`stun.l.google.com`, `stun1.l.google.com`) to find a direct peer-to-peer path, which reveals
    your IP address to Google. You can change or clear the STUN servers in the voice settings.
  - **Online GIFs:** only if the host configures a Giphy or Tenor API key. Searches go through
    your server, preview images load from the provider in the client, and a GIF you send is
    downloaded by the server and stored like any other attachment.
  - **Music bot catalog:** only when someone uses the bot. The host computer queries Internet
    Archive, Wikimedia Commons, and Radio Browser for discovery (Jamendo too, if the host
    configured a client ID), and fetches the audio or radio streams people play.

See **[Security and Backup](docs/SECURITY_BACKUP.md)** for the full model, and
**[SECURITY.md](SECURITY.md)** for reporting vulnerabilities (please don't open a public issue
with exploit details or personal data).

## Documentation

| Guide | What it covers |
| --- | --- |
| [Install Guide](docs/INSTALL_GUIDE.md) | Installing Host, Client, and Android step by step |
| [Host Guide](docs/HOST_GUIDE.md) | Creating and operating your server, dashboard, invitations |
| [Client Guide](docs/CLIENT_GUIDE.md) | Joining a server and using Siow on Windows |
| [Android Guide](docs/ANDROID_GUIDE.md) | Siow on Android, including LAN certificate trust |
| [Network Guide](docs/NETWORK_GUIDE.md) | Certificates, DNS, firewall, port forwarding, CGNAT, TURN |
| [Connection Intelligence](docs/CONNECTION_INTELLIGENCE.md) | How Siow diagnoses connection problems |
| [Security and Backup](docs/SECURITY_BACKUP.md) | Security model, backups, upgrades, data locations |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Common problems and fixes |
| [Releasing Guide](docs/RELEASING.md) | How releases are built, signed, and verified |

Feature and developer notes: [Custom Emojis](docs/CUSTOM_EMOJIS.md) ·
[GIF Messaging](docs/GIF_MESSAGING.md) ·
[Mentions & Typing](docs/MENTIONS_AND_TYPING.md) ·
[Sound Notifications](docs/SOUND_NOTIFICATIONS.md) ·
[Voice Activity & Presence](docs/VOICE_ACTIVITY.md) ·
[Release Requirements](docs/RELEASE_REQUIREMENTS.md).
The full index, grouped by audience, is in [docs/README.md](docs/README.md).

## FAQ

<details>
<summary><b>Do I need a domain name or a paid server?</b></summary>

No paid service is required. For access over the internet you need a reachable address — a domain
name or stable public IP pointing at your connection, a valid certificate for that name, and port
forwarding (or a reverse proxy you operate). On a LAN, a certificate for the LAN hostname or IP
works if every client trusts its CA — note that the Android app trusts only the Android *system*
trust store, so a private CA installed by the user does not work there; use a publicly trusted
certificate for a hostname that resolves to the LAN address, or an overlay network that issues
one. See the [Network Guide](docs/NETWORK_GUIDE.md) and the
[Android Guide](docs/ANDROID_GUIDE.md#3-certificates-and-lan-servers).

</details>

<details>
<summary><b>What if my internet provider uses CGNAT?</b></summary>

If your ISP uses carrier-grade NAT or blocks inbound connections, classic port forwarding cannot
work and Siow cannot create a public path for you. Use an HTTPS overlay network or a reachable
reverse proxy that you operate. The Host Dashboard's **Check public IP** result, compared with
your router's WAN address, helps detect CGNAT.

</details>

<details>
<summary><b>Voice or screen sharing doesn't connect. Why?</b></summary>

WebRTC media tries direct peer-to-peer connections first. On restrictive networks a TURN relay is
required; Siow does not bundle or deploy one automatically. You can configure a separately
operated TURN relay (for example coturn) in each client's voice settings.

</details>

<details>
<summary><b>Why does Windows warn me when I run the installer?</b></summary>

The Windows binaries are not Authenticode-signed yet, so SmartScreen shows an unknown-publisher
warning. Download only from this repository's Releases page and verify the SHA-256 against
`SHA256SUMS.txt` before continuing.

</details>

<details>
<summary><b>Where is my data stored?</b></summary>

On the host's machine, under `%APPDATA%\com.siow.host` (including the SQLite database and
uploads). Uninstalling keeps Host data by default — deleting it is strictly opt-in. Back up that
folder before upgrades or moves.

</details>

## For developers

Siow is one codebase that produces three products:

| Area | Location | Stack |
| --- | --- | --- |
| Desktop & web UI | `src/` | React + TypeScript, Vite (Host and Client editions compiled separately) |
| Desktop shell & server | `src-tauri/` | Rust, Tauri, Axum, Tokio, rustls, SQLite |
| Android client | `android/` | Native Kotlin + Jetpack Compose |
| Tests & tooling | `e2e/`, `src-tauri/tests/`, `scripts/release/` | Unit, browser E2E, Rust integration, and Android JVM tests |

The `host-edition` Cargo feature includes the server runtime and Host Dashboard; the Client build
compiles them out entirely. All editions speak the same HTTPS/WSS protocol.

<details>
<summary><b>Build from source</b></summary>

Prerequisites: Windows 10/11 x64 with Visual Studio C++ Build Tools and the WebView2 runtime,
Rust stable (MSVC toolchain), Node.js 24+, and — for Android — JDK 17 with Android SDK 35.

```powershell
npm ci
npm run typecheck

# Host frontend / Client frontend
npm run build
npm run build:client

# Windows installers and standalone server
npm run build:installer:host
npm run build:installer:client
cargo build --release --manifest-path src-tauri/Cargo.toml --features host-edition --bin siow-server
```

Android:

```powershell
cd android
.\gradlew.bat :app:testDebugUnitTest --rerun-tasks --console=plain
.\gradlew.bat :app:assembleRelease :app:bundleRelease --console=plain
```

Copy `android/keystore.properties.example` to `android/keystore.properties` and point it at your
own release keystore to sign release builds. Never commit the properties file, keystore, or
passwords.

Public builds ship with no server prefill. For a private build, an operator may set an editable
first-run suggestion via `VITE_SIOW_SERVER_URL` (Windows Client), `SIOW_CLIENT_ENDPOINT` /
`endpoint.txt` (Client runtime), or `-PsiowServerUrl=...` / `SIOW_SERVER_URL` (Android). A
prefill is only a suggestion in the form: it is never contacted automatically and never overrides
a saved server choice.

</details>

<details>
<summary><b>Run the tests</b></summary>

```powershell
npm run typecheck

npm run test:unit

npm run build:client
node e2e/client.e2e.mjs

cargo test --manifest-path src-tauri/Cargo.toml --features host-edition
cargo test --manifest-path src-tauri/Cargo.toml --lib

cd android
.\gradlew.bat :app:testDebugUnitTest --rerun-tasks --console=plain
```

The browser E2E runs a real headless server against the built Client frontend and needs a Chromium
executable usable by `playwright-core` (see `e2e/lib.mjs`). The destructive
`e2e/installer.e2e.mjs` installs/uninstalls both Windows products and deletes Siow app-data for
the current profile — run it only in a clean disposable Windows VM, never on a machine with a real
Siow installation. CI runs the type-check, unit tests, client build, Rust suites, Android JVM
tests, and version-consistency checks on every push.

</details>

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull
request, and follow [SECURITY.md](SECURITY.md) for security reports. Never commit credentials,
signing material, personal endpoints, local machine paths, logs, or build artifacts.

## License

Siow is licensed under the **GNU Affero General Public License v3.0 only** (`AGPL-3.0-only`).
See [LICENSE](LICENSE). Third-party components retain their own licenses; for example, bundled
Vazirmatn font license information is included under `android/app/src/main/assets/licenses/`.

---

<div align="center">

**Siow** — a small, private place for your people, on a computer you control. 🏠

</div>
