# Siow — Release and Packaging Requirements

These requirements apply to every published Siow release. Build outputs, installers, local
verification artifacts, and internal operational reports are intentionally not versioned; build from
a clean checkout and keep installer and verification artifacts out of Git.

## Two separate Windows x64 products, one shared codebase

Siow is distributed as **two distinct Windows products** (plus the native Android client):

| Product | Installer file | Audience | Contains |
| --- | --- | --- | --- |
| **Siow Host** | `Siow-Host-Setup-x64-<version>.exe` | Anyone who wants to create and operate an independent Siow server | Complete embedded server runtime (`siow-server.exe`), SQLite database and file storage, first-run setup, Host Dashboard, server configuration, invitations, network/TLS diagnostics **plus** all normal client features (chat, voice, screen sharing, file sharing). The host creates its own admin account, database, config and certificates and participates at the same time. |
| **Siow Client** | `Siow-Client-Setup-x64-<version>.exe` | Friends and regular users joining an existing server | Client application only: no built-in server; the user enters their own HTTPS server address on first launch (the choice is saved and can be changed/disconnected at any time), then sign-in / invitation registration plus chat, voice, screen sharing and file sharing, live ping and automatic reconnection. |
| **Siow for Android** | `Siow-Android-<version>.apk` / `Siow-Android-<version>.aab` | Android users joining a server | Native Kotlin/Compose client that connects to a Siow server over HTTPS/WSS. The APK is for direct installation; the AAB is the signed App Bundle for bundle-store distribution. |

The release also includes `Siow-Host-Server-<version>-x64.exe`, the same headless `siow-server.exe`
runtime embedded in the Host installer, provided separately for advanced/headless hosting.

### Rules

- Both Windows products and the Android client come from the **same shared codebase** and speak the
  identical, compatible protocol. Do not fork into unrelated apps or duplicate the source tree.
- **Siow Client must not expose** the Host Dashboard, server start/stop controls, server
  configuration, host commands, `siow-server.exe`, or any administrative features. This must be
  enforced in the build (compiled out at compile time), not merely hidden with CSS.
- **Siow Host** keeps full client functionality while hosting.
- **Every Host installation is independent and owner-neutral:**
  - A fresh Host install has no owner data, no preconfigured server, no account, no certificate or
    private key, no database, no sessions and no saved credentials.
  - First-run setup collects the server name, admin (owner) account, optional public address,
    port/network settings, maximum active members, and TLS certificate/key file paths, then
    initializes a fresh database and configuration under `%APPDATA%\com.siow.host`.
  - The Host distribution (installer, `dist` frontend bundle, embedded server binary and docs) must
    contain **zero** owner-specific information: no personal domain or IP address, no personal
    email/username/account, no TLS certificate/key or ACME data, no SQLite database, no sessions,
    friends, settings, production environment variables, tokens, passwords, local paths or machine
    configuration.
  - Each Host generates independent session tokens and stores passwords as salted Argon2 hashes;
    it never reads, imports, connects to or deletes another installation's data.
  - Public Client and Android release artifacts contain **no built-in or preconfigured server
    endpoint**. An optional build/runtime prefill may only prefill the editable first-run address
    form; it is never contacted automatically and never overrides a saved server choice. Clients
    never silently redirect a stored server choice to a different address, and never accept
    plaintext HTTP for remote or LAN servers.
- Both Windows installers are independent NSIS packages with distinct product names, identifiers
  (`com.siow.host` / `com.siow.client`), install folders and Start Menu entries, and must work on a
  clean Windows 10/11 x64 machine without Rust, Node, Python or any other development tooling.
- Transport security is mandatory for network use: HTTPS/WSS with valid matching certificate and
  key files; no plaintext fallback for remote hosts and no certificate bypass in clients.
- Upgrades must preserve user settings and data (uploads, database, `settings.json`); old databases
  are migrated additively.
- Uninstalling removes program files and shortcuts but must **not** silently delete user data.
  Interactive uninstall data deletion is opt-in only, and silent uninstall deletes app data only
  with an explicit `/DELETEAPPDATA` switch.
- **Test each installer separately** in an isolated environment (install, first-run initialization
  where applicable, launch, upgrade over the previous version, uninstall) with fresh test data before
  release. Never run destructive installer tests against a live installation or real data folder.

## Release assets

A version's GitHub Release contains exactly five downloadable assets plus `SHA256SUMS.txt` — six
files in total:

- `Siow-Host-Setup-x64-<version>.exe`
- `Siow-Host-Server-<version>-x64.exe`
- `Siow-Client-Setup-x64-<version>.exe`
- `Siow-Android-<version>.apk`
- `Siow-Android-<version>.aab`
- `SHA256SUMS.txt` (sha256sum-compatible checksums for all five assets, flat filenames)

Releases published manually from a verified release package may also include `manifest.json` and
`release-notes.md` for artifact metadata, signing details, verification logs and supporting
documentation. The five binaries and `SHA256SUMS.txt` remain the download set covered by
`sha256sum -c`.

Release notes must describe Host, standalone server, Client and Android as separate downloads,
include version, architecture, sizes, SHA-256 values, signing disclosures (Windows binaries are
Authenticode-unsigned; the Android APK/AAB certificate is self-signed), installation instructions
and Host-specific release notes (first-run setup, independent data folder, public address/member
limit, backups/recovery, uninstall data retention). They must not claim physical-device, real
two-party media, internet/DNS/router/CGNAT, public certificate or TURN testing that was not
performed. Public releases are published from the public repository; release assets and checksums
are available to anyone, while private signing keys and certificates are never published.

## Build implementation

1. The Cargo feature `host-edition` (enabled for Host builds) compiles the server modules, host Tauri
   commands and embedded server dependency; the Client build omits them.
2. A Vite build-time edition flag (`VITE_SIOW_EDITION=client|host`) compiles out the host-mode UI
   (welcome "Host a server" card, setup screen, Host Dashboard, host-only settings and strings) from
   the Client bundle. Host builds ignore `.env.client` and contain no preset server endpoint. Public
   Client builds also leave `VITE_SIOW_SERVER_URL` unset so no prefill is compiled in.
3. Two Tauri build configurations come from the same project:
   - `src-tauri/tauri.server.conf.json` — `productName: "Siow Host"`, identifier `com.siow.host`,
     description and NSIS settings for `Siow-Host-Setup-x64-<version>.exe` (`npm run
     build:installer:host`).
   - `src-tauri/tauri.client.conf.json` — `productName: "Siow Client"`, identifier
     `com.siow.client`, NSIS settings for `Siow-Client-Setup-x64-<version>.exe` (`npm run
     build:installer:client`).
4. Build order at release time:
   - `npm run build:installer:host` → scan Host `dist` and generated NSIS for owner/legacy strings
     and verify `siow-server.exe`, product name and `/DELETEAPPDATA` behavior.
   - `cargo build --release --manifest-path src-tauri/Cargo.toml --features host-edition --bin siow-server`
     → stage `Siow-Host-Server-<version>-x64.exe` and confirm it matches the embedded server.
   - `npm run build:installer:client` → verify no host commands, host UI or `siow-server.exe`.
   - `.\gradlew.bat :app:assembleRelease :app:bundleRelease` from `android/` → verify APK and AAB
     signatures and package identity.
   - Stage all five assets with their release names, generate `SHA256SUMS.txt`, test, then publish.
