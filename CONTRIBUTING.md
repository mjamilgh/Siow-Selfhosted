# Contributing to Siow

Thanks for your interest in Siow. The project is a self-hosted app for small, trusted groups, and
contributions should keep it that way: self-hosted, owner-neutral, and safe by default. That means
no hidden server endpoint, no embedded credentials, and no personal infrastructure references —
in code, tests, docs, or screenshots.

## Reporting bugs and requesting features

- **Bugs and feature requests:** open an issue using the templates. They ask for the product,
  version, and steps to reproduce, which is what makes a report actionable.
- **Never include personal data** in an issue: no real server addresses, invitation codes,
  passwords, tokens, certificates, private keys, databases, or other people's messages. Use
  example values such as `chat.example.com`.
- **Security vulnerabilities** do not belong in public issues or pull requests. Report them
  privately as described in [SECURITY.md](SECURITY.md).
- Before filing, check the [Troubleshooting guide](docs/TROUBLESHOOTING.md) and existing issues —
  certificate and network problems in particular are often already covered there.

## Development setup

Prerequisites:

- Windows 10/11 x64 with Visual Studio C++ Build Tools and the WebView2 runtime
- Rust stable with the MSVC toolchain
- Node.js 24+ and npm
- JDK 17 and Android SDK 35 for Android work

Install frontend dependencies with `npm ci`.

## Checks to run

Run the checks that match what you touched before opening a pull request. CI runs the same set;
the full list is also in the README's [developer section](README.md#for-developers).

```powershell
npm run typecheck
npm run test:unit
npm run build
npm run build:client
cargo test --manifest-path src-tauri/Cargo.toml --features host-edition
cargo test --manifest-path src-tauri/Cargo.toml --lib
```

Android unit tests, from `android/`:

```powershell
.\gradlew.bat :app:testDebugUnitTest --console=plain
```

The browser end-to-end test (`node e2e/client.e2e.mjs`, after `npm run build:client`) runs a real
headless server and needs a Chromium executable usable by `playwright-core`. The destructive
`e2e/installer.e2e.mjs` installs and uninstalls both Windows products and deletes Siow app-data —
run it only in a clean, disposable Windows VM, never on a machine with a real Siow installation.

If a check cannot run in your environment, say so in the pull request instead of guessing.

## Code style

- Follow `.editorconfig` (UTF-8, LF line endings, 2-space indent; 4 spaces for Rust and Kotlin)
  and the conventions of the file you are editing.
- Match the existing structure: shared UI and protocol code stays shared, and edition-specific
  code stays behind the existing Host/Client split.
- Keep user-facing strings in both languages. Siow ships in Persian (RTL) and English, so new UI
  text needs both, and layouts must work right-to-left.
- Prefer small, focused changes over sweeping refactors, and avoid adding dependencies unless
  they clearly pay for themselves. Keep lockfiles (`package-lock.json`, `src-tauri/Cargo.lock`)
  in sync with manifest changes.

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
  packaging, permissions, or network requirements, and add new guides to
  [docs/README.md](docs/README.md). Write what the code actually does; do not claim real-world
  behavior that was not verified, and do not paste dated test logs into the docs.
- **Tests and checks.** Add or update tests for behavior changes.

## Pull requests

- Describe the problem, the change, and how it was tested. The pull request template has the
  checklist.
- Keep changes focused and preserve unrelated work.
- Do not add release binaries, screenshots containing private data, or generated build outputs.
- By contributing, you agree that your contributions are licensed under the project's
  `AGPL-3.0-only` license.

## Security reports

Do not report security vulnerabilities through public issues or pull requests. Follow
[SECURITY.md](SECURITY.md).
