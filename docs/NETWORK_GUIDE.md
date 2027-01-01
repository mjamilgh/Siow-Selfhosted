# Siow — Firewall, Port Forwarding & Networking Guide

Siow is designed to be reachable with **one single inbound TCP port**: **TCP 8787** by default.
That one port carries everything Siow itself needs — the **HTTPS** API, authentication, file
uploads/downloads, **WSS** real-time messaging and call signaling — using **TLS**. Voice and
screen-sharing media use direct **WebRTC peer-to-peer** connections and need **no extra inbound
router ports**.

> **Transport security is mandatory for network access.** The embedded server refuses to start on
> anything other than loopback without a valid certificate and private key, and Siow Client rejects
> remote plaintext `http://` / `ws://` endpoints. Plain HTTP/WS is available **only** when the
> server binds to `127.0.0.1` / `localhost` / `::1` for local development and automated tests.
> See section 4 for generic domain/certificate setup and DNS/TLS requirements.

## Port summary

| What | Protocol / port | Where it is needed |
| --- | --- | --- |
| Siow server (HTTPS API, WSS messaging/signaling, files) | **TCP 8787** inbound over TLS (default; configurable 1024–65535) | Siow Host: Windows Firewall + router port forwarding (for friends outside the LAN) |
| Optional TLS-terminating reverse proxy (Caddy / nginx, e.g. port 443) | **TCP 443** inbound (and TCP 80 for ACME HTTP-01 / redirects) | **Only if you put a reverse proxy in front of Siow.** Then forward 443 (and 80) instead of exposing 8787 |
| ACME certificate validation (Let's Encrypt etc.) | **TCP 80** (HTTP-01) or **TCP 443** (TLS-ALPN-01) inbound, **or** no inbound port with DNS-01 | Only while issuing/renewing a certificate; DNS-01 needs no inbound port at all |
| WebRTC voice / screen media (direct P2P) | Outbound/established UDP (ephemeral, NAT-traversed via STUN) | No inbound router port and no separate firewall rule needed; peers connect directly |
| Optional self-hosted TURN relay (coturn) | UDP/TCP 3478, optionally TLS 5349, plus the relay UDP range you configure (e.g. 49160-49200) | **Only if you deliberately run coturn** on a reachable computer; forwarding/opening those ports is separate from Siow and never required for direct P2P |
| Music bot (`Siow Music`) audio sources | **Outbound** HTTPS (TCP 443 or the URL's port) from the host computer to the audio/radio host; plain **HTTP** only for hostnames the owner explicitly allowlists | Siow Host (outbound). No additional configured port is opened: the bot's Opus audio reaches listeners over the existing WebRTC stack (server-hosted ICE peer with ephemeral UDP sockets, signaled over the existing WSS connection). The bot peer currently uses host candidates only; listeners separated from the host by NAT/firewall may not receive bot audio until server-side TURN/ICE configuration is added. Voice/screen share between people still uses the optional TURN relay as before |
| Music bot (`Siow Music`) catalog & radio discovery | **Outbound** HTTPS (TCP 443) from the host computer to `archive.org` (Internet Archive), `commons.wikimedia.org` (Wikimedia Commons), `de1.api.radio-browser.info` (Radio Browser), and `api.jamendo.com` only when a Jamendo client ID is configured | Siow Host (outbound), used by `/search`, `/play <query>` and `/radio`. No inbound port. Private/loopback/link-local addresses are always blocked (SSRF protection), including across redirects. If outbound access is blocked the bot reports discovery as unavailable, while direct audio URLs and `/radio` playback of reachable streams still work |

- The default listen address is **`0.0.0.0`** (all IPv4 interfaces) and the default port is **8787 (TCP)**.
  Both can be changed during setup or later in the Host Dashboard server configuration (restart required).
  The Host app accepts ports **1024–65535**; using the standard HTTPS port 443 requires a reverse proxy
  (section 4.3).
- The Host Dashboard always shows the active port (e.g. **TCP port 8787**) and whether the server is
  running **HTTPS/WSS enabled** or **Plain HTTP on 127.0.0.1 only (local development/tests)**. If you
  change the port, use that port in the firewall rule, router rule and addresses below instead of 8787.
  The firewall rule name follows the port: `Siow Host (TCP <port>)`.
- **Outbound access for the music bot**: the server (host computer) needs outbound HTTPS for catalog
  discovery (Internet Archive, Wikimedia Commons, Radio Browser) and for the audio/radio URLs users
  request. Outbound access on common HTTPS ports is normally allowed by home routers/firewalls; no
  inbound rule or router port forward is needed for music. `http://` audio/radio URLs are rejected
  unless the owner adds that exact hostname to the Host Dashboard's plain-HTTP music host allowlist,
  and private/loopback/link-local addresses remain blocked. See [`HOST_GUIDE.md`](HOST_GUIDE.md) §10.

## 1. Windows Firewall on the host computer

Windows may block incoming connections to a new program until you allow it. Siow's Host Dashboard makes
this explicit:

1. Open **Host Dashboard → Network diagnostics → Run diagnostics**.
2. Check the **Windows Firewall (inbound TCP 8787)** section. It reports whether the rule
   `Siow Host (TCP 8787)` exists.
3. If it is missing, click **Create firewall rule**. Windows shows a UAC administrator prompt. The rule opens
   **inbound TCP 8787 only** and applies to the **Private** and **Domain** profiles by default. Tick
   *Also allow on Public networks* only when you actually use a Public network profile and accept the extra exposure.

Manual alternative (elevated PowerShell):

```powershell
New-NetFirewallRule -DisplayName "Siow Host (TCP 8787)" -Direction Inbound -Action Allow `
  -Protocol TCP -LocalPort 8787 -Profile Private,Domain
```

Or with `netsh` (elevated Command Prompt):

```bat
netsh advfirewall firewall add rule name="Siow Host (TCP 8787)" dir=in action=allow enable=yes protocol=TCP localport=8787 profile=private,domain
```

Notes:

- Set your home Wi-Fi/Ethernet network profile to **Private** (Settings → Network & Internet → Wi-Fi/Ethernet
  → network properties → Network profile type: Private). The diagnostics section lists your active profiles
  and warns when one is Public. Never open ports on a Public profile unnecessarily.
- The rule opens TCP 8787 only. Do **not** create inbound rules for UDP media ports — WebRTC establishes
  peer-to-peer paths through NAT traversal and needs none.
- If you use a TLS-terminating reverse proxy on port 443, allow **TCP 443** (and TCP 80 if the proxy
  needs it for ACME or HTTP→HTTPS redirects) instead, and do **not** open 8787 on the firewall for a
  loopback-only Siow listener. If you use HTTP-01/TLS-ALPN-01 ACME validation with Siow directly on
  8787, ports 80/443 must be reachable at least while the certificate is issued or renewed.
- The server itself can only run plaintext on loopback. If the Host Dashboard reports
  *Plain HTTP on 127.0.0.1 only*, friends on other computers cannot connect — add certificate and
  private key paths in **Server configuration** first.

## LAN setup without a public domain

Friends on the **same Wi-Fi/LAN** do not need a public domain, router port forwarding, or a change to
router settings. They still need **HTTPS** and a certificate their device trusts — Siow Client and
Siow for Android never accept plaintext `http://` for a LAN address and have no certificate bypass.

1. **Give the host computer a stable LAN address.** Either reserve its LAN IP in your router's DHCP
   settings (for example `192.168.1.20`) or use a local hostname that resolves on your LAN (for
   example `siow.lan` via router DNS / mDNS). Use the same name or IP in the certificate that clients
   will type.
2. **Obtain a certificate that covers that LAN address.**
   - **Private CA (works fully offline):** create your own small CA (for example with `openssl` or
     `mkcert`) and issue a server certificate whose **Subject Alternative Name (SAN)** contains the
     exact LAN IP address (`IP:192.168.1.20`) and/or the LAN hostname (`DNS:siow.lan`). Configure the
     resulting cert/key PEM files in Host Setup or **Host Dashboard → Server configuration**.
   - **Public CA with DNS-01:** if you control a domain, you can issue a publicly trusted certificate
     for a name that resolves to the LAN IP (for example `siow.example.com` with a local DNS entry or
     hosts file pointing at `192.168.1.20`). The name clients type must match the certificate SAN.
   - Certificates must be valid (not expired / not yet valid) and match the private key; the Host
     validates this at startup and refuses to start on a non-loopback bind without them.
3. **Make the certificate trusted on every client device.** A self-signed certificate or a private CA
   is rejected unless its root certificate is installed in the device's trust store:
   - **Windows (Siow Client / Siow Host Connect screen):** import the private CA root certificate
     into *Trusted Root Certification Authorities* for the current user or computer
     (`certmgr.msc`), then restart Siow Client.
   - **Android:** the shipped Siow for Android app trusts only the **system** certificate store
     (see the [Android Guide](ANDROID_GUIDE.md#3-certificates-and-lan-servers)). Installing a CA
     through Android's *Install a certificate → CA certificate* user menu is **not** trusted by the
     app, so a private CA must be in the device's system trust store (for example through enterprise
     device management/MDM, a managed device, or an OEM-provided system CA option), or you can build
     your own APK with a network security configuration that explicitly trusts your CA, or use a
     publicly trusted certificate for a hostname that resolves to the LAN IP. There is no bypass
     option in the app.
   - Clients must connect using the same address that appears in the certificate SAN. An IP address
     and a hostname are not interchangeable for certificate validation.
4. **Allow the port on Windows Firewall** for the Private network profile (section 1). Bind Siow to
   *All network interfaces* and use the HTTPS/WSS listener; loopback-only plaintext mode is not
   reachable from other devices.
5. **Connect from each device.** On Siow Client press the address form / **Change server**, enter the
   HTTPS address shown in the Host Dashboard (for example `https://192.168.1.20:8787` or
   `https://siow.lan:8787`), press **Check server**, then sign in or register with an invitation
   code. On Android enter the same address on the connect screen. The Host Dashboard lists the
   `https://<lan-ip>:<port>` URLs as a convenience; the chosen address is saved on that device only.
6. **Verify:** the Host Dashboard's **HTTPS / WSS transport** panel runs a local handshake and reports
   the certificate SANs; a client on another LAN device is the real test. If the certificate lacks the
   LAN IP/hostname or its CA is not trusted on the device, the client rejects the connection and
   shows a certificate/reachability error.

No router port forwarding and no public DNS are needed for LAN-only use. Remote access (friends on
other networks) is covered in the next sections.

## 2. Router port forwarding (friends on other networks)

Every Siow Client and Android install starts without a fixed server address: the user enters the
server's HTTPS address on first launch (or changes it later with **Change server**). An optional
build/runtime prefill (`VITE_SIOW_SERVER_URL`, `SIOW_CLIENT_ENDPOINT`, `endpoint.txt` on Windows;
`siowServerUrl` / `SIOW_SERVER_URL` on Android) only fills in the editable address form — it is
never contacted automatically and never overrides a saved choice. See
[`CLIENT_GUIDE.md`](CLIENT_GUIDE.md) for the Windows flow and the
[Android Guide](ANDROID_GUIDE.md) for Android. Siow Host itself has no preset server endpoint; it
also keeps a manual **Join a friend → Connect to a server** screen that accepts an address (a
scheme-less address is treated as `https://`).

For friends on **different networks / the internet**:

1. Find your router's local address (usually `http://192.168.1.1` or `http://192.168.0.1`) and sign in to
   its admin page.
2. Give this computer a **fixed LAN IP** in the router's DHCP settings (DHCP reservation), for example
   `192.168.1.20`. A changing IP breaks the forwarding rule.
3. Create **one** port-forwarding rule (direct Siow listener):
   - external (WAN) **TCP 8787** → this computer's LAN IP (e.g. `192.168.1.20`)
   - internal **TCP 8787**
   - protocol **TCP only**
   - (If you use a reverse proxy on 443, forward **TCP 443** — and TCP 80 if needed — to the proxy
     computer instead and keep 8787 closed.)
4. On the host computer create the Windows Firewall rule above for inbound **TCP 8787** and keep the network
   profile **Private**.
5. Make sure the certificate matches how friends reach the server (see section 4): use a domain
   name you control (for example `chat.example.com`) with an A record pointing at your public IP
   and a certificate for that name; forward TCP 8787 to this computer and tell friends to enter
   `https://chat.example.com:8787` in Siow Client or Siow for Android (or run a reverse proxy on
   443 and use `https://chat.example.com`). The Host Dashboard shows your LAN addresses and, via
   **Check public IP** in diagnostics, your public IP address.

**Only TCP 8787 (or 443 for a reverse proxy) is needed for Siow itself.** Do not forward any other
ports on the router for chat, voice, screen sharing or files: messaging/signaling/files all travel
through the single TLS port and WebRTC media is negotiated peer-to-peer.

The Host Dashboard also states clearly: remote internet reachability is **not verified from the host
computer** — the local/LAN checks prove the server is running and reachable locally. A friend on
another network (for example via mobile data) must confirm the server is reachable from there (Siow
Client shows *Can't connect right now* and retries automatically until the connection succeeds; a
certificate problem produces the same card).

## 3. CGNAT and restrictive ISPs

Some ISPs (mobile networks, fibre-to-the-building, shared apartment networks) do not allow any incoming
connections — the router's WAN address is not a real public address (carrier-grade NAT, often
`100.64.0.0/10`). With CGNAT, router port forwarding **cannot work**, for Siow or for a reverse proxy
on the host.

How to recognise it: open **Host Dashboard → Run diagnostics → Check public IP** and compare the displayed
public IP with the WAN/internet address shown in your router's admin page. If they are different, you are
behind CGNAT.

Workaround — a private overlay network (free for personal use):

1. Install **Tailscale** (recommended) or **ZeroTier** on the host computer and on every friend's computer.
2. Sign in / join the same tailnet or network.
3. **HTTPS is still required.** Overlay addresses such as Tailscale's `100.x.y.z` are not loopback, so
   Siow Client rejects `http://100.x.y.z:8787` (and `ws://…`) exactly like any other remote
   plaintext address. Although the overlay itself encrypts traffic with WireGuard, Siow's own TLS
   requirement is not bypassed. Choose one of:
   - **Tailscale HTTPS (easiest):** give the host a publicly trusted certificate for its tailnet
     name — Tailscale can issue one for the machine's MagicDNS name (`tailscale cert
     <machine>.<tailnet>.ts.net`, or automatically through **Tailscale Serve** HTTPS) — configure
     those PEM files as Siow's certificate and key, and use
     `https://<machine>.<tailnet>.ts.net:8787` as the endpoint (or point Tailscale Serve on 443 at
     the loopback listener). Every tailnet member resolves the name; no public DNS, port forwarding
     or router changes are needed.
   - **Your own domain via DNS-01:** obtain a certificate for a domain you control and make that name
     resolve to the host's overlay IP for the friends (for example through Tailscale Split DNS or a
     hosts entry); the certificate must match the name clients use.
   - **Private CA:** issue a certificate for the overlay name/IP from a private CA and install that
     CA's root certificate in the Windows trust store of every friend's computer. Ordinary clients
     reject a self-signed certificate that is not trusted there.
4. Each friend enters the HTTPS address on first launch (or switches to it with **Change server**):
   `https://<machine>.<tailnet>.ts.net:8787` for a Tailscale-issued certificate, or the overlay
   name/IP covered by your private-CA certificate. The address is saved locally per device. A
   packager may also set an optional prefill (`VITE_SIOW_SERVER_URL` on Windows or
   `SIOW_SERVER_URL` on Android), but it is only shown in the editable form and never contacted
   automatically. The Host Dashboard lists the host's LAN, overlay (Tailscale) and other addresses
   as a convenience.
5. If your ISP blocks inbound connections (CGNAT) and you do not want a paid relay, this overlay
   approach is the supported self-hosted workaround. A TURN relay is not required for chat, files,
   or direct WebRTC media; see section 5 if direct voice/screen connections fail.

## 4. HTTPS / TLS certificates, domains and public IP

Siow itself does not run ACME and does not bundle any certificate or private key. Every Siow Host
installation is independent: it **loads and validates PEM files that you provide at runtime** and
hot-reloads renewed files. Because remote plaintext is rejected, a network-reachable server needs a
trusted certificate that matches the address clients use. Obtain certificates with your preferred
ACME client and configure the certificate and private key paths in Host Setup or Host Dashboard →
Server configuration; Siow validates the files at startup and hot-reloads renewed files. No
certificate or key is reused between installations or shipped with the installer.

### Remote self-hosting over the internet (own domain / DNS requirements)

Using `chat.example.com` and `203.0.113.10` as placeholders for a name and public IP **you**
control (they are not registered, provided or used by Siow):

1. **A hostname you control**, for example `chat.example.com`.
2. **Public DNS:** create an **A record** `chat.example.com → 203.0.113.10` (your real public IP). Add an **AAAA** record
   only if this computer really has a working public IPv6 address and Siow (or the proxy) is
   reachable on it; a stale AAAA record makes clients try IPv6 and fail. Wait for propagation
   (`nslookup chat.example.com` should return your public IP).
3. **Certificate from a free ACME CA** for exactly that hostname. Any ACME client that can write a
   full-chain PEM certificate and an unencrypted PEM private key works, for example:
   - **win-acme** (Windows), **lego**, **certbot** or **acme.sh** — use **DNS-01** validation if your
     DNS provider has an API (no inbound port needed, works even if ports 80/443 are blocked), or
     **HTTP-01 / TLS-ALPN-01** if TCP 80 / 443 can reach the ACME client;
   - **Caddy** can obtain and renew certificates automatically if you use it as the reverse proxy
     (section 4.3), but note that Siow's own HTTPS listener still needs PEM files from an ACME
     client if you want TLS all the way to Siow.
   Example (certbot standalone HTTP-01, requires TCP 80 reachable at this computer while issuing):
   `/etc/letsencrypt/live/chat.example.com/fullchain.pem` and `privkey.pem`.
4. **Stable PEM paths and renewal:** place the full-chain certificate and private key at paths the
   Siow process can read, and have the ACME client's renewal deploy the renewed files to the **same
   paths** (or point Siow directly at the ACME client's live PEM files). Siow reads them in place and
   checks for changes every **30 seconds**; a valid renewed pair is hot-reloaded atomically without
   dropping connections. A broken/expired renewal is rejected and the previous certificate stays
   active. Do not use an encrypted private key; Siow expects an unencrypted PEM key (PKCS#1, PKCS#8
   or SEC1, exactly one key). On Windows, restrict the key file's ACL to the account running Siow
   (for example with `icacls`); the Host Dashboard reports broad ACLs as a warning. On Unix-like
   systems group/other-readable key files are rejected at startup.
5. **Configure Siow:** in **Host Setup** (first run) or **Host Dashboard → Server configuration**:
   - *Listen on*: **All network interfaces (`0.0.0.0`)** (or `127.0.0.1` when behind a reverse proxy,
     section 4.3)
   - *Port*: **8787** (or any port 1024–65535)
   - *Certificate file*: path to the full-chain PEM (leaf + intermediates)
   - *Private key file*: path to the matching private key PEM
   - tick the confirmation that the certificate is publicly trusted and matches the address friends
     use, **Save configuration**, then **stop and start** the server.
   Siow validates the pair at startup and at every reload: expired or not-yet-valid certificates,
   certificates without any DNS or IP subjectAltName, mismatched keys or malformed/encrypted keys
   are rejected with a clear error and **no plaintext fallback**.
6. **Point clients at the same name:**
   - *Siow Client (Windows) / Siow for Android:* on first launch enter
     `https://chat.example.com:8787` in the server address form, press **Check server** (Android:
     continue), then sign in or register with an invitation code. The address is saved on that
     device and used on later launches; **Change server** switches to another server. The name in
     the URL must match a subjectAltName in the certificate.
   - *Optional prefill for an organization's own installer builds:* a packager may set
     `VITE_SIOW_SERVER_URL=https://chat.example.com:8787` (or `SIOW_CLIENT_ENDPOINT` /
     `%APPDATA%\com.siow.client\endpoint.txt` on Windows; `siowServerUrl` / `SIOW_SERVER_URL` for
     Android). This only prefills the editable address form; it is never contacted automatically
     and never replaces a saved server choice. Public release builds ship with no prefill.
   - *Siow Host's Connect screen / browsers:* enter `chat.example.com:8787` or
     `https://chat.example.com:8787`.
7. **Router/firewall:** forward **TCP 8787** → host LAN IP port 8787 and create the Windows Firewall
   rule for 8787 (section 1–2). With HTTP-01/TLS-ALPN-01, also allow TCP 80/443 to the ACME client
   while it validates (or use DNS-01 to avoid that).
8. **Verify from outside:** the Host Dashboard's **HTTPS / WSS transport** panel performs a local
   handshake and health check and shows whether the certificate validates against this computer's
   OS trust store and which SANs it contains — it does **not** prove external reachability. A friend
   on another network must actually connect (and e.g. `https://chat.example.com:8787/api/health`
   should return `"secure":true`).

### 4.2 Built-in TLS behavior (what Siow enforces)

- **TLS stack:** `rustls` with the `ring` provider inside the embedded server. Supports **TLS
  1.3** (preferred) and **TLS 1.2** (minimum floor); older protocol versions are rejected. ALPN is
  restricted to `http/1.1`; TLS 0-RTT / early data is disabled; the server cipher order is used.
- **Startup validation before binding:** certificate and key files are parsed and validated before
  the database is opened or the listener binds: PEM/X.509 parsing, validity period (expired /
  not yet valid rejected), at least one DNS or IP subjectAltName, certificate/key public-key match,
  exactly one supported unencrypted private key, and private-key permission checks. On Unix-like
  systems a key readable by group/others is rejected; on Windows a broad ACL is reported in
  diagnostics.
- **Plaintext guard:** if no certificate/key is configured, `start_server` refuses any bind address
  that is not loopback with: *"HTTPS/TLS is required unless the server binds to localhost; plaintext
  HTTP/WS is only allowed on 127.0.0.1/::1/localhost for development and automated tests"*. The Host
  setup form and Server configuration enforce the same rule, and loopback plaintext requires an
  explicit acknowledgement. Plain HTTP sent to the TLS port is not answered as HTTP and never
  downgrades the connection.
- **One port, HTTPS + WSS:** the HTTPS API, file uploads/downloads and the WebSocket endpoint
  (`/ws?token=…`, derived as `wss://…`) all share the single TLS listener.
- **Security headers on every response** (HTTP layer): `Strict-Transport-Security: max-age=31536000`
  when TLS is enabled, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy: camera=(), microphone=(self), geolocation=(),
  payment=(), usb=()`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none';
  base-uri 'none'; form-action 'none'` (downloaded attachments additionally use a sandbox CSP),
  `X-Permitted-Cross-Domain-Policies: none`, `Cache-Control: no-store`, `Pragma: no-cache`.
- **Certificate hot reload:** a watcher polls the cert/key files every **30 seconds** (file length +
  modification time) and swaps the validated pair into the live listener atomically; **Reload
  certificates** in the Host Dashboard applies a change immediately. Failed reloads keep the
  previous known-good certificate active, record `last_reload_error` in diagnostics and are logged
  without key material.
- **Diagnostics (no secrets):** the Host Dashboard reports certificate subject/issuer/validity/SANs,
  days remaining, renewal-due state (14 days before expiry for 90-day certificates; one third of the
  certificate's own lifetime for short-lived certificates), whether the served chain validates
  against the OS trust store, TLS protocol range, private-key-permission status, reload count, last
  reload attempt/success/error, and a real local TLS handshake + `/api/health` probe. Private key
  contents and the key file path are never included in diagnostics, logs, APIs or binaries.
- **Host's own window (Siow Host only):** the host app connects to its own
  `https://127.0.0.1:<port>` listener (and `wss://127.0.0.1:<port>/ws`). Because a public-domain or
  public-IP certificate does not cover `127.0.0.1`, Siow Host pins its embedded WebView2 to
  the **exact active leaf certificate** of its own running in-process server — only
  `https`/`wss` to `127.0.0.1` on the active port, no credentials in the URL, leaf certificate
  byte-equal to the configured one (the pin follows hot reloads automatically). Everything else is
  cancelled. This pin applies **only** to the host's own window; Siow Client, browsers and
  remote endpoints always use normal Windows trust-store + name validation with no bypass.
- **Client-side enforcement:** see [`CLIENT_GUIDE.md`](CLIENT_GUIDE.md) section 2 — scheme-less
  addresses become `https://`, remote `http://` is rejected before any request or token is sent,
  `wss://` is derived from `https://`, redirects are refused, final response/upload URLs are checked
  for downgrade, and legacy stored remote `http://` endpoints are upgraded to `https://`.

### 4.3 Reverse proxy alternative (Caddy / nginx on port 443)

Because Siow's Host app only accepts ports 1024–65535, the standard HTTPS port **443** requires a
TLS-terminating reverse proxy on the same (or another reachable) computer that forwards to Siow.

- The proxy presents a publicly trusted certificate for `chat.example.com` on TCP **443** and forwards
  to Siow on **`127.0.0.1:8787`**. Friends use `https://chat.example.com` (default port 443).
- **Recommended: TLS also on the Siow listener.** Configure Siow with the same certificate/key files
  and bind it to `127.0.0.1` (TLS is optional on loopback but works normally), so the upstream leg is
  `https://127.0.0.1:8787` and no Siow traffic is plaintext at all. The proxy must send SNI
  `chat.example.com` and trust the public chain (Caddy: `transport http { tls_server_name
  chat.example.com }`; nginx: `proxy_ssl_server_name on; proxy_ssl_name chat.example.com;`).
- **Loopback-only plaintext upstream (alternative):** if the proxy and Siow run on the same computer
  you may instead let Siow bind `127.0.0.1` without certificates (the explicit *This computer only*
  loopback development mode); the proxy alone faces the network on 443. In that case **never** open or
  forward TCP 8787 in Windows Firewall/router, and do not change Siow's bind address to `0.0.0.0`.
- The proxy **must support WebSocket upgrades** for `/ws` (the only WebSocket route), allow long-lived
  connections and uploads at least as large as Siow's configured attachment limit (default 100 MB),
  and forward the `Authorization` header (default behavior).

Caddy example (Caddy obtains/renews the public certificate for `chat.example.com` itself; Siow on
`127.0.0.1:8787` with TLS enabled using PEM files from your ACME client):

```caddyfile
chat.example.com {
    reverse_proxy https://127.0.0.1:8787 {
        transport http {
            tls_server_name chat.example.com
        }
    }
}
```

nginx example (certificate paths illustrative):

```nginx
server {
    listen 443 ssl;
    server_name chat.example.com;

    ssl_certificate     C:/certs/chat.example.com/fullchain.pem;
    ssl_certificate_key C:/certs/chat.example.com/privkey.pem;

    client_max_body_size 110m;   # >= Siow max attachment size (default 100 MB)

    location / {
        proxy_pass https://127.0.0.1:8787;
        proxy_ssl_server_name on;
        proxy_ssl_name chat.example.com;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
        proxy_request_buffering off;
    }
}
```

Notes:

- If the proxy forwards to a loopback **plaintext** Siow listener, change `proxy_pass` to
  `http://127.0.0.1:8787` and remove the two `proxy_ssl_*` lines.
- The Host Dashboard's local probe always connects to Siow's own listener, so with a loopback-only
  plaintext upstream it will show the loopback dev state; the public HTTPS check is the proxy's
  certificate plus a real client connection from outside.
- The proxy does not change WebRTC media: voice and screen streams still go directly between
  participants (DTLS-SRTP).

## 5. Optional self-hosted TURN relay (coturn) — not required for direct P2P

Siow tries direct peer-to-peer WebRTC connections first using free public STUN servers
(`stun.l.google.com:19302`, `stun1.l.google.com:19302`). This works for most home networks. Only when NAT
or a strict firewall blocks direct connections do you need a TURN relay. Siow does not bundle, require,
or automatically deploy TURN, and no VPS or paid service is needed: TURN must be **separately configured
and reachable infrastructure** that you operate (for example **coturn**, free and open source, on a
computer or server with a reachable address), and each participant must enter its URL and credentials in
**Settings → Voice & Network**. A relay running on a host behind CGNAT or a closed firewall is not
reachable and will not help.

If you deliberately run coturn on the host computer, these are coturn's **own** ports — open/forward them
in addition to TCP 8787:

| coturn port | Purpose |
| --- | --- |
| UDP **3478** and TCP **3478** | Standard TURN listening port (`turn:` — control traffic not encrypted) |
| TCP **5349** (optional) | TURN over TLS (`turns:`, only if configured with a certificate) |
| UDP relay range you configure, e.g. **49160–49200** | Relay allocation range (`min-port`/`max-port` in `turnserver.conf`); forward the same UDP range on the router |

Example `turnserver.conf` essentials:

```ini
listening-port=3478
min-port=49160
max-port=49200
realm=siow.example
user=siow:choose-a-strong-password
lt-cred-mech
fingerprint
```

Then open Windows Firewall (and router port forwarding for internet friends) for UDP/TCP 3478 and the UDP
relay range you chose. On **each participant's device** open **Settings → Voice & Network** and enter the
TURN URL (for example `turn:203.0.113.10:3478`, or `turns:chat.example.com:5349` when coturn has a
trusted certificate), TURN username and password; leave *Always relay through TURN* off unless direct
connections keep failing. Changes apply the next time you join voice.

Notes:

- **Encryption:** WebRTC media (voice and screen) is always **DTLS-SRTP-encrypted between the
  participants**; a TURN relay only forwards those encrypted packets and never sees media keys or
  plaintext media. What TURN adds is *control-plane* exposure: with a `turn:` URL the allocation
  request, username and password travel without TLS; use a `turns:` URL with a certificate trusted by
  the participants' computers if you want TLS on that leg too.
- coturn needs a publicly reachable IP. If the host ISP uses CGNAT, a coturn relay on the host computer
  cannot be reached from the internet either — use Tailscale/ZeroTier (section 3) or a relay elsewhere.
- Direct P2P remains the default; coturn is strictly optional and only helps participants whose networks
  block direct media.
- These ports are never listed as Siow requirements: the Host Dashboard mentions them only in the
  *Optional TURN relay (coturn on your own computer)* note.

## 6. Adaptive transports, failover and Connection Intelligence

Siow has a client-side adaptive transport layer on **Windows (Host and
Client)** and **Android**. It uses the same existing self-hosted endpoint and does
not add a listening port, DNS record, certificate or cloud dependency. Full
details are in [`docs/CONNECTION_INTELLIGENCE.md`](CONNECTION_INTELLIGENCE.md);
the summary is:

- Services and fallback order:
  - `messaging`: **WSS → HTTPS** (HTTPS is used for the message endpoints when
    WSS is unavailable/degraded).
  - `presence`: **WSS only** — presence updates arrive over the WebSocket; HTTPS
    is tracked separately for reachability/reconnect probing and does not deliver
    presence.
  - `files`: **HTTPS** only.
  - `voice` / `screen`: **WebRTC P2P UDP → WebRTC P2P TCP → TURN UDP → TURN TCP**.
    Direct P2P is always tried first; TURN is only eligible when a `turn:`/`turns:`
    URL is explicitly configured and authorized.
- Health is scored per service and transport from real observations (WSS
  heartbeat/RTT, HTTPS request outcomes, WebRTC RTP bytes/packets, jitter, loss,
  throughput). Signaling success never marks voice/screen media healthy; media
  requires verified RTP bytes/packets.
- Failover happens on hard failure immediately and on sustained degradation after
  a short window (or immediately at the emergency score threshold). Recovery to
  the preferred path requires confirmed observations, a cooldown and minimum dwell
  time; retries use bounded exponential backoff with jitter and a retry budget.
  The state is exposed as `probing`, `active`, `degraded`, `failing`,
  `failover`, `recovering` or `exhausted`.
- **HTTP/2** is negotiated by the HTTP stack and is not independently selectable;
  **HTTP/3** is not supported by this self-hosted stack. Both are shown as
  unsupported in diagnostics rather than silently attempted.
- The Windows **Settings → Connection Intelligence** panel and the Android
  **Connection Intelligence** dialog show connection levels, active transports,
  fallback/recovery status, support matrix, health metrics and recent events.
  Windows can also run a local ICE path probe and export a sanitized diagnostic
  report/event log (IPs masked unless explicitly revealed).
- Certificate validation and TLS behavior are unchanged; no validation bypass or
  downgrade was added. No new ports are required. Optional TURN/coturn ports
  remain the operator's explicit choice (section 5) and must be opened/approved
  separately if relay support is desired.

Validation note: this layer was verified by typecheck, unit/integration tests and
Windows/Android builds in the development environment. Real-device tests (a
physical Android phone, two-device voice/screen calls, Wi-Fi↔cellular switching,
CGNAT/strict-firewall networks and a live TURN relay) still need to be performed
by a human before relying on those scenarios in production.

## 7. Quick checklist

- [ ] Host: Siow Host running, Host Dashboard shows **TCP port 8787** and **HTTPS/WSS enabled**
      (not *Plain HTTP on 127.0.0.1 only*); optional **Public address / domain** set to the address
      friends will use.
- [ ] Certificate + private key files configured in Host Setup / Server configuration; the **HTTPS / WSS
      transport** panel shows the expected subject/SANs, valid dates and **Client trust** (trusted by the
      OS trust store, or a CA you deliberately installed on clients).
- [ ] Certificate matches the address friends use — a domain name with an A record to your public IP is the
      reliable choice (section 4), or a trusted IP-SAN certificate for LAN use.
- [ ] Friends enter the same `https://` address in Siow Client or Siow for Android on first launch (or
      with **Change server**); any prefill is only an editable suggestion, never an automatic target.
- [ ] Windows Firewall rule `Siow Host (TCP 8787)` exists (Private/Domain) and the network profile is Private
      — or TCP 443/80 for a reverse proxy, with 8787 kept loopback-only.
- [ ] Router: DHCP reservation + forwarding rule for TCP 8787 (or 443 for a proxy) — only for friends outside
      the LAN.
- [ ] Public IP vs. router WAN IP compared; if they differ (CGNAT) → Tailscale/ZeroTier **with HTTPS**
      (section 3) instead of port forwarding.
- [ ] ACME renewal is scheduled and writes renewed PEM files to the paths Siow reads (or the proxy renews
      automatically); Siow hot-reloads within 30 seconds.
- [ ] A friend on another network tested connecting from outside (the host computer cannot verify this itself).
- [ ] Optional: open **Settings → Connection Intelligence** (Windows) or the **Connection Intelligence**
      button on the Profile screen (Android) after connecting to see the selected transports, fallback state and
      health. It shows `exhausted`/unsupported reasons instead of faking connectivity when a path is unavailable.
- [ ] Real-device check (not automated): test Wi-Fi ↔ cellular switching and a two-device voice/screen call;
      these scenarios require physical devices and real networks.
- [ ] Optional TURN/coturn ports opened and configured by participants only if direct P2P fails; use `turns:`
      with a trusted certificate if TURN control traffic must be encrypted too.
- [ ] Optional music bot: the host computer can make outbound HTTPS requests to the catalog providers and
      audio/radio hosts used by your members; plain-HTTP audio hosts are only added deliberately in the Host
      Dashboard allowlist, and no music-specific inbound port is opened.
