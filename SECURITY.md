# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 1.0.x | Yes |
| Older or unreleased builds | No |

## Reporting a vulnerability

Please report security issues privately using **GitHub Security Advisories** for this repository
(the **Security** tab → **Report a vulnerability**). Do not open a public issue, discussion, or pull
request containing exploit details, credentials, private keys, personal domains, IP addresses, or
user data.

Include:

- A clear description of the issue and its impact.
- The affected component (Host, Client, Android, server, or documentation) and version.
- Reproduction steps or a minimal proof of concept using synthetic test data only.
- Any suggested mitigation, if known.

Never send real production credentials, signing keys, databases, certificates, or private user data.
If you need to demonstrate a TLS or credential issue, generate fresh test material locally.

## Security model and scope

- **Self-hosted by design:** the Host operator controls the server, SQLite database, uploads, and
  configuration. The Host can read stored messages and files; chat and file storage are **not**
  end-to-end encrypted. Voice and screen media use DTLS-SRTP peer-to-peer encryption.
- **Transport security:** HTTPS/WSS is mandatory for non-loopback servers. Clients validate server
  certificates against the operating system trust store with hostname/IP matching, refuse redirects,
  and offer no certificate bypass. Plain HTTP is accepted only for loopback development and tests.
- **Accounts:** fresh Host installations have no default account. Passwords are stored as salted
  Argon2 hashes; sessions are revocable and invitations are single-use. Operators are responsible for
  strong owner credentials, TLS private-key protection, firewall rules, and backups.
- **Packaging:** Windows installers and the standalone server executable are currently
  Authenticode-unsigned. Android release builds use a self-signed release certificate. Download
  artifacts only from this repository's GitHub Releases page and verify them against
  `SHA256SUMS.txt`.
- **Out of scope:** issues requiring a compromised Host, physical device access, altered local
  binaries, third-party TURN/overlay infrastructure you configure, or unsupported operating systems
  and clients. Report vulnerabilities in third-party dependencies to their maintainers as well.

## Release integrity

Release checksums are published as `SHA256SUMS.txt` alongside the five release assets. Releases
prepared manually may also include `manifest.json` and `release-notes.md` with artifact metadata
and verification details; the automated release workflow publishes the assets and checksums only.
Signing keys and passwords are never stored in the repository.
