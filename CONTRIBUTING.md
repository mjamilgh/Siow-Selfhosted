# Contributing to Siow

Thanks for your interest in Siow. Contributions should keep the project self-hosted, owner-neutral,
and safe by default: no hidden server endpoint, no embedded credentials, and no personal
infrastructure references.

## Development setup

Prerequisites:

- Windows 10/11 x64 with Visual Studio C++ Build Tools and the WebView2 runtime
- Rust stable with the MSVC toolchain
- Node.js 24+ and npm
- JDK 17 and Android SDK 35 for Android work

Install frontend dependencies with `npm ci`. Run the checks described in the [README](README.md#testing)
and in CI before opening a pull request:

```powershell
npm run typecheck
npm run build:client
node e2e/security.unit.mjs
cargo test --manifest-path src-tauri/Cargo.toml --features host-edition
```

Android unit tests can be run from `android/` with `.\gradlew.bat :app:testDebugUnitTest --console=plain`.

## Guidelines

- **Keep editions separated.** Host-only UI, commands, and server code must stay compiled out of the
  Client build. Both Windows products and the Android client must use the same protocol and shared
  behavior.
- **No personal or local data.** Do not commit credentials, tokens, private keys, certificates,
  keystores, `android/keystore.properties`, `.env` files, databases, logs, crash dumps, local
  filesystem paths, personal domains, public IPs, or internal reports and session transcripts.
- **No hidden defaults.** New installations must require the user to configure their own server
  address. An optional prefill may only populate the editable first-run form and must never be
  contacted automatically or override a saved choice.
- **TLS stays mandatory** for non-loopback servers. Do not add certificate bypasses, plaintext remote
  fallbacks, or downgrade paths.
- **Keep documentation accurate.** Update the relevant guide under `docs/` when changing behavior,
  packaging, permissions, or network requirements. Do not claim unverified real-world behavior.
- **Tests and checks.** Add or update tests for behavior changes. Keep lockfiles (`package-lock.json`,
  `src-tauri/Cargo.lock`) in sync with manifests and avoid adding unnecessary dependencies.

## Pull requests

- Describe the problem, the change, and how it was tested.
- Keep changes focused and preserve unrelated work.
- Do not add release binaries, screenshots from private data, or generated build outputs.
- By contributing, you agree that your contributions are licensed under the project's
  `AGPL-3.0-only` license.

## Security reports

Do not report security vulnerabilities through public issues or pull requests. Follow
[SECURITY.md](SECURITY.md).
