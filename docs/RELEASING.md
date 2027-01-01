# Releasing Siow

Siow uses [Semantic Versioning](https://semver.org/): release tags are `vMAJOR.MINOR.PATCH`, with an
optional prerelease suffix such as `v1.1.0-rc.1`. Stable releases are published as normal GitHub
Releases; tags with a prerelease suffix are published as prereleases and are not marked Latest.

A version's GitHub Release contains five downloadable assets plus `SHA256SUMS.txt` — six files in
total:

| Asset | Product / platform | Source |
| --- | --- | --- |
| `Siow-Host-Setup-x64-<version>.exe` | Siow Host — Windows 10/11 x64 (server runtime + Host Dashboard + client) | `tauri.server.conf.json` build (`npm run build:installer:host`) |
| `Siow-Host-Server-<version>-x64.exe` | Siow Host standalone server runtime — Windows 10/11 x64 (headless `siow-server.exe`) | `cargo build --release --manifest-path src-tauri/Cargo.toml --features host-edition --bin siow-server` |
| `Siow-Client-Setup-x64-<version>.exe` | Siow Client — Windows 10/11 x64 | `tauri.client.conf.json` build (`npm run build:installer:client`) |
| `Siow-Android-<version>.apk` | Siow for Android 7.0+ (API 24+) | signed `release` Gradle variant (`:app:assembleRelease`) |
| `Siow-Android-<version>.aab` | Siow for Android App Bundle | signed `release` Gradle bundle (`:app:bundleRelease`) |
| `SHA256SUMS.txt` | All platforms | Generated from the five assets above |

Releases published manually from a verified release package may also include `manifest.json`
(artifact sizes, checksums, signing and verification metadata) and `release-notes.md`.
`SHA256SUMS.txt` covers exactly the five downloadable release assets, with flat filenames, so
`sha256sum -c SHA256SUMS.txt` works after downloading the assets and checksum file into one folder.

Debug builds, build caches, signing material, certificates, private keys, databases and runtime data
are never attached to a release. The Host distribution must contain no owner-specific data (domain,
IP, accounts, certificates, keys, databases, sessions, settings, tokens or local machine paths).

## 1. Prepare the version

Update every version-bearing file before tagging:

- `package.json` and `package-lock.json` (for example with `npm version X.Y.Z --no-git-tag-version`)
- `src-tauri/Cargo.toml`, and the `siow` package entry in `src-tauri/Cargo.lock`
- `src-tauri/tauri.conf.json`, `src-tauri/tauri.server.conf.json`, `src-tauri/tauri.client.conf.json`
- `src/lib/api.ts` (`clientVersion`)
- `android/app/build.gradle.kts` (`versionName`, and increment `versionCode` for every published APK)
- `android/app/src/main/java/com/siow/mobile/data/ApiClient.kt` (`USER_AGENT` and `clientVersion`)

Then verify that the tag and all files agree:

```powershell
node scripts/release/verify-version.mjs v1.1.0
```

The check validates the Host/Client product names, identifiers and installer scripts in addition to
the version strings above.

A release may also include hand-written notes at `docs/releases/v1.1.0.md`. If that file exists, the
workflow uses it as the release body; otherwise GitHub generates release notes from commits and the
categories in `.github/release.yml`.

## 2. Test the release candidates

Before pushing a tag, verify in an isolated environment with fresh test data:

1. Build the Siow Host installer with `npm run build:installer:host` on Windows, then:
   - scan `dist/` and the generated installer/NSIS script for owner-specific or legacy data
     references;
   - verify the NSIS script contains `siow.exe`, `siow-server.exe`, product name `Siow Host`,
     identifier `com.siow.host`, Start Menu folder `Siow Host`, firewall rule naming, and opt-in
     `/DELETEAPPDATA` uninstall behavior with no reference to `com.siow.server`;
   - install cleanly, complete first-run setup with fresh test credentials and test TLS
     certificates in a temporary profile, verify the fresh database under
     `%APPDATA%\com.siow.host\server\siow.db`, no inherited owner config and no production server
     connections;
   - verify the Host Dashboard starts, a Client connects to the test Host over HTTPS/WSS, and data
     in any existing live installation or data directory is untouched.
2. Build the standalone server with
   `cargo build --release --manifest-path src-tauri/Cargo.toml --features host-edition --bin siow-server`
   on Windows, confirm it matches the embedded `siow-server.exe` in the Host installer, and check
   its command-line options from the [Host Guide](HOST_GUIDE.md).
3. Build the Siow Client installer with `npm run build:installer:client` on Windows, verify that it
   is the client (not Host: no `siow-server.exe`, no host commands or Host Dashboard), and test
   install, launch, first-run onboarding with a clean profile (empty server form, no default
   endpoint), entering a server address, **Check server**, sign-in/invitation, saved-server
   reconnect on the next launch, **Change server**, and connection over HTTPS/WSS. Confirm the
   public build contains no prefill (`VITE_SIOW_SERVER_URL` unset) and the installed bundle contains
   no personal domain/IP, local user path, certificate or secret.
4. Build the signed Android release APK and AAB with `.\gradlew.bat :app:assembleRelease
   :app:bundleRelease` from `android/`, verify both with `apksigner verify` /
   `jarsigner -verify`, check package identity with `aapt2 dump badging`, and smoke-test the APK on
   an emulator or physical device (first-run server form, certificate validation, connect, change
   server). Confirm the APK and AAB contain no baked-in server URL unless deliberately prefilled
   for a private build.
5. Confirm that no private endpoint, certificate, private key, database or credential is committed
   to the repository or included in the Host, Client or Android distributions. Scan built bundles
   and assets for personal domains/IPs, local user-profile paths and key/secret markers
   before publishing. Keep the original locally built files unchanged until the release is
   published.

## 3. GitHub Actions release workflow

`.github/workflows/release.yml` is started manually with **Actions → Release → Run workflow** and a
tag input such as `v1.1.0`. It does not publish automatically when a tag is pushed, so manual
publication and workflow-driven publication cannot overwrite each other. It performs these jobs:

1. **Prepare** — checks out the requested tag, validates the version files, and verifies that all
   required signing secrets are configured. If a release for the tag already exists (draft or
   published), the run fails without touching it.
2. **Windows host** — checks out the tag on `windows-latest`, runs `npm ci` and
   `npm run build:installer:host`, scans the Host `dist/` bundle for owner/legacy strings, verifies
   the generated NSIS script contains `siow-server.exe`, `Siow Host` and `DELETEAPPDATA` and does
   not reference `com.siow.server`, and stages the installer as
   `Siow-Host-Setup-x64-<version>.exe`. The same job builds the headless server with
   `cargo build --release --manifest-path src-tauri/Cargo.toml --features host-edition --bin siow-server`
   and stages it as `Siow-Host-Server-<version>-x64.exe`.
3. **Windows client** — runs `npm run build:installer:client` on `windows-latest` and stages the
   NSIS installer as `Siow-Client-Setup-x64-<version>.exe`.
4. **Android client** — checks out the tag on `ubuntu-latest`, runs
   `:app:assembleRelease :app:bundleRelease` with JDK 17 and Android SDK 35, verifies the APK
   signature with `apksigner` and its package identity, version, and non-debuggable status with
   `aapt2`, verifies the AAB with `jarsigner -verify`, and stages
   `Siow-Android-<version>.apk` and `Siow-Android-<version>.aab`. Signing material exists only in
   temporary runner storage and is removed in an `always()` step.
5. **Publish** — downloads all five built artifacts, requires exactly the Host installer, Host
   standalone server, Client installer, APK and AAB, generates `SHA256SUMS.txt`, creates a draft
   GitHub Release, downloads the uploaded assets from GitHub, verifies the downloaded files against
   the checksums and the local artifacts, and only then publishes the release (as a prerelease when
   the tag has a suffix).

The workflow uses standard GitHub-hosted runners and first-party GitHub actions, plus the
`dtolnay/rust-toolchain` and `android-actions/setup-android` setup actions. No paid services or
repository-stored secrets are required to run CI; Android release signing secrets are needed only
for the manual release workflow.

### Required repository secrets

Configure these under **Settings → Secrets and variables → Actions** before running the release
workflow. They are repository secrets, never files in Git:

| Secret | Contents |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | Base64 encoding of the Android release keystore (`.jks`) |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Release key alias |
| `ANDROID_KEY_PASSWORD` | Key password |

Example setup from a machine that holds the local release keystore:

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\path\to\release.jks")) |
  gh secret set ANDROID_KEYSTORE_BASE64 --repo mjamilgh/Siow-Selfhosted
gh secret set ANDROID_KEYSTORE_PASSWORD --repo mjamilgh/Siow-Selfhosted
gh secret set ANDROID_KEY_ALIAS --repo mjamilgh/Siow-Selfhosted
gh secret set ANDROID_KEY_PASSWORD --repo mjamilgh/Siow-Selfhosted
```

Use the same release keystore for every APK update; Android only installs an update over an existing
app when it is signed by the same certificate. Back up the keystore and passwords outside the
repository. If a secret is missing, the workflow fails in **Prepare** before building or publishing
anything.

## 4. Publish a version

Once the version bump and verification are complete and merged to `main`:

```powershell
git tag -a v1.1.0 -m "Siow v1.1.0"
git push origin v1.1.0
```

Then open the **Release** workflow under the repository's **Actions** tab, choose **Run workflow**,
and enter `v1.1.0` as the tag. The workflow does not trigger on tag pushes. A failed run leaves no
published release. If it failed before creating the draft, fix the problem and re-run the workflow.
If an unfinished draft release exists, delete that draft (keep the tag), then re-run the workflow;
the guard intentionally never deletes or overwrites an existing release automatically.

The workflow refuses to run for a tag whose release already exists, so never delete or overwrite an
existing release to retry — fix the issue and use a new version tag, or update the release manually
with verified assets and checksums.

When publishing or updating a release manually from a verified release package, upload all five
assets plus `SHA256SUMS.txt` (and `manifest.json` / `release-notes.md` when prepared), verify every
uploaded asset by downloading it again and checking the hash against `SHA256SUMS.txt`, and keep
existing assets intact unless they are being intentionally replaced. Release notes must include all
five assets, version, architecture, sizes, SHA-256 values, signing disclosures, install
instructions, and honest verification limitations. In particular, disclose that Windows binaries
are Authenticode-unsigned and the Android release certificate is self-signed.

## 5. Security rules

- Never commit signing keystores, `android/keystore.properties`, passwords, certificates, private
  keys, personal endpoints, databases, or runtime data.
- Public release artifacts must not contain a built-in/default server endpoint, personal domain/IP
  address, personal email, local machine path, token, certificate or private key. Any endpoint
  prefill is opt-in at build/runtime and only prefills the editable first-run form.
- Do not attach debug or unpackaged builds to a release. Windows release binaries are currently
  Authenticode-unsigned and Android release builds use a self-signed certificate; always disclose
  this in the release notes and verify checksums before running them. The Host installer is a
  normal release asset alongside the standalone server, Client, APK and AAB.
- Do not delete or rewrite existing tags or releases to work around a failure.
- Publish only after the release assets, SHA-256 checksums, signature verification and leak scan have
  been checked. Signing keys and certificates are never published.
