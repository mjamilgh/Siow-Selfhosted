# Siow documentation

Start with the [project README](../README.md) if you just want to download Siow and get a group
running. The guides below go deeper, grouped by who they are for.

## For users

Joining someone else's server, or just using the app day to day:

- [Client Guide](CLIENT_GUIDE.md) — Siow Client on Windows: connecting, registering with an
  invitation code, and using chat, voice, and settings.
- [Android Guide](ANDROID_GUIDE.md) — Siow for Android: installing, connecting, certificates on
  LAN servers, and permissions.
- [Troubleshooting](TROUBLESHOOTING.md) — common problems and fixes for hosts and clients.

## For hosts and operators

Running a server for your group:

- [Install Guide](INSTALL_GUIDE.md) — installing Siow Host, Siow Client, and the Android app,
  including signing/SmartScreen notes and uninstalling.
- [Host Guide](HOST_GUIDE.md) — first-run setup, the Host Dashboard, invitations, members,
  domain/TLS, data and backups, and the music bot.
- [Network Guide](NETWORK_GUIDE.md) — firewall, port forwarding, certificates, DNS, CGNAT,
  reverse proxies, and the optional TURN relay.
- [Security, Backup and Recovery](SECURITY_BACKUP.md) — the security model, where data lives,
  backups, upgrades, and what to do if something goes wrong.
- [Connection Intelligence](CONNECTION_INTELLIGENCE.md) — how clients measure connection health,
  fail over between transports, and explain problems.

## For developers

Feature internals and implementation notes. These describe how things work today; they are not
user manuals:

- [Custom Emojis](CUSTOM_EMOJIS.md) — server emoji library, validation, permissions, and storage.
- [GIF Messaging](GIF_MESSAGING.md) — uploaded GIFs and the optional Giphy/Tenor provider.
- [Mentions & Typing Indicators](MENTIONS_AND_TYPING.md) — mention autocomplete/rendering and the
  typing protocol.
- [Sound Effects & Notification Settings](SOUND_NOTIFICATIONS.md) — the local synthesized sound
  layer and its preferences.
- [Voice Activity, Presence & Notices](VOICE_ACTIVITY.md) — `voice.activity` events, presence
  indicators, and activity notices.
- [Release and Packaging Requirements](RELEASE_REQUIREMENTS.md) — what a release must contain and
  the rules around packaging and signing.

Contributing? See [CONTRIBUTING.md](../CONTRIBUTING.md).

## Releases

- [Releasing Siow](RELEASING.md) — how releases are versioned, built, signed, and published.
- [Siow v1.0.0 release notes](releases/v1.0.0.md) — the first public self-hosted release.
- Downloads and checksums live on the
  [GitHub Releases page](https://github.com/mjamilgh/Siow-Selfhosted/releases); the
  [CHANGELOG](../CHANGELOG.md) is a short index into them.
