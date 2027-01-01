# Connection Intelligence and Adaptive Transports

This document describes the adaptive connectivity layer added to the **self-hosted**
Siow editions: **Siow Host / Siow Client (Windows)** and **Siow for Android**. It
covers the transport order, failover/recovery rules, how health is measured, the
diagnostics UI, and what is intentionally *not* supported.

The feature is entirely client-side and works against the existing self-hosted
server. It does **not** require any cloud deployment or cloud account, a paid
service, a VPS, Docker/WSL, or a mandatory third-party relay, and it does **not**
open a new listening port on the host, change DNS/TLS settings, or alter the
existing HTTPS/WSS API.

## 1. Services and transport order

Each service is evaluated independently. The ordered fallback chains are the same
on desktop and Android.

| Service | Fallback order | Notes |
| --- | --- | --- |
| `messaging` | `wss` → `https` | Real-time WebSocket first; HTTPS request fallback for channel and direct messages when WSS is unavailable/degraded. |
| `presence` | `wss` → `https` | Presence rides the WebSocket; HTTPS is tracked as the fallback path for the same endpoint (for example reconnect/probe/API activity) while presence updates themselves still arrive over the socket. |
| `files` | `https` | Uploads/downloads always use the authenticated HTTPS endpoint. |
| `voice` | WebRTC P2P UDP → WebRTC P2P TCP → TURN UDP → TURN TCP | Direct P2P is preferred. TURN candidates are only usable when a TURN relay is explicitly configured and authorized (see section 6). |
| `screen` | WebRTC P2P UDP → WebRTC P2P TCP → TURN UDP → TURN TCP | Same media path policy as voice; screen RTP observations are recorded separately. |

Unsupported paths are never selected and appear in diagnostics with a reason:

- **HTTP/2** is reported as `negotiated-by-stack-not-independently-selectable`
  (or `http2-not-supported`) rather than a separately chosen transport. The HTTP
  client may negotiate HTTP/2 automatically over TLS, but Siow does not try to
  force or fail over to a distinct HTTP/2 transport.
- **HTTP/3 (QUIC)** is not supported self-hosted and is reported as
  `not-supported-self-hosted`.
- **TURN** transports are reported as unsupported/unauthorized
  (`no-turn-relay-configured`, `turn-relay-not-authorized`,
  `turn-udp-not-configured`, `turn-tcp-not-configured`) unless the relay is
  explicitly configured and not disabled by policy.
- **WSS/HTTPS** require a secure endpoint. A loopback plaintext development
  endpoint keeps its existing behavior but is not treated as a secure production
  transport.

The mapping of transport IDs to services is mirrored in the desktop UI
(`src/components/ConnectionIntelligence.tsx`) and Android dialog
(`ui/ConnectionIntelDialog.kt`).

## 2. Adaptive Transport Intelligence engine

Both platforms implement the same deterministic engine:

- Desktop reference: `src/lib/ati.ts` (TypeScript), runtime wiring in
  `src/lib/transport.ts`.
- Android mirror: `data/Ati.kt` (Kotlin), runtime helper in
  `data/TransportRuntime.kt`.

The engines contain no timers of their own. The app drives `select()`/`tick()`
periodically and requests probes through `planProbes()`. All windows, history and
retry counters are bounded.

### 2.1 Health and scoring

Health is maintained per **(service, transport)** pair from real observations
only:

- recent sample window (default 24 samples),
- success/failure, latency, jitter, packet loss, timeout rate, throughput,
  instability/drop count,
- consecutive failures and recent failures,
- a 0–100 score with quality buckets `unknown`, `good`, `fair`, `poor`, `down`,
- `available` (last observation succeeded and no hard failure is pending) and
  `confirmed` (a success was observed after the last failure).

Observation timestamps are supplied by the caller; the engine clamps invalid
values and never invents samples. An observation for one service/transport never
updates a different pair.

### 2.2 Failure classification

Errors are classified into: `none`, `dns`, `tls`, `tcp`, `timeout`, `offline`,
`ws`, `ice`, `relay_unavailable`, `auth`, `rate_limit`, `http`, `server_stopping`,
`unknown`. Authentication/authorization failures (`401`/`403` and token errors)
are treated as `auth` and do not trigger transport churn; the app keeps the
existing sign-in/re-auth flow. Server restart/shutdown (`server_stopping`),
rate limiting (`429`), HTTP 4xx/5xx, DNS/TLS/TCP/timeouts and WebRTC ICE/relay
errors are distinguished for policy and diagnostics.

### 2.3 State machine

Per service the decision state is one of:

| State | Meaning |
| --- | --- |
| `probing` | Preferred/supported transport selected but not yet confirmed by an observation, or the active transport is degraded without a sustained-degraded window yet. |
| `active` | Preferred transport is available, confirmed and healthy. |
| `degraded` | Active transport is still available but its score is below `failBelow` and the degradation has not yet caused a failover. |
| `failing` | Active transport has samples and is no longer available, while no viable alternative has been selected yet. |
| `failover` | A viable fallback transport is active because the preferred transport hard-failed or stayed degraded past the sustain window. |
| `recovering` | Fallback is active while the preferred path is being retried with bounded backoff; a recovery probe/observation has succeeded or is pending cooldown. |
| `exhausted` | No supported/viable transport exists (for example offline, or all candidates failed). Nothing is claimed healthy. |

Transition policy (defaults in `DEFAULT_ATI_CONFIG` / `AtiConfig`):

- **Hard failure:** an active transport that becomes unavailable (`!available`,
  or media without verified RTP) fails over immediately to the best viable
  candidate in order, provided one exists. If none exists, the service reports
  `exhausted` (or stays `failing`/`probing` for the first preferred failure while
  it is still the only candidate).
- **Soft degradation:** once the active score stays below `failBelow` (55) for
  `degradeSustainMs` (2500 ms), or immediately falls below `emergencyBelow` (30)
  or has a timeout rate of at least 50%, the service fails over to a viable
  fallback if one exists. Otherwise it reports `degraded`.
- **Recovery:** while on a fallback, the service only returns to the preferred
  transport when the preferred path is viable, its score is at least
  `recoverAbove` (78), `failoverCooldownMs` (5000 ms) has elapsed since the
  failover, and `minimumDwellMs` (1500 ms) has elapsed on the fallback. A
  recovered preferred path must be confirmed by real observations
  (`requireConfirmedRecovery: true`).
- **Anti-flap:** cooldown after failover, minimum dwell on fallback, and bounded
  recovery scheduling prevent rapid oscillation.
- **Retries:** recovery probes use exponential backoff from `retryBaseMs`
  (1000 ms) up to `retryMaxMs` (30000 ms) with ±20% jitter (`retryJitter: 0.2`),
  capped by `retryBudget` (5) attempts per `retryBudgetWindowMs` (60 s). When
  the budget is exhausted the state is `budget_exhausted` in recovery
  diagnostics; the fallback stays active and the UI states that retries are
  paused until the window allows more.
- **Probe cadence:** the engine exposes a probe plan with intervals by health
  (`probeHealthyMs` 15 s, `probeDegradedMs` 5 s, `probeStandbyMs` 20 s). Probes
  are handled by each platform's runtime; observations from normal traffic also
  feed the health windows.

### 2.4 Media truthfulness rule

Signaling success (WSS/HTTPS, ICE gathering or SDP exchange) is **never** treated
as media being healthy. For `voice` and `screen`:

- A success observation requires **verified RTP bytes and packets** counted from
  the live peer connection (both `bytes > 0` and `packets > 0`; supplying only
  one counter never verifies media), plus real stats-derived metrics where
  available (RTT/latency, jitter, packet loss, throughput).
- A media transport that is not yet verified by RTP is not called healthy; it
  may remain `probing`/unavailable for that service.
- Media failures are recorded from ICE/peer state and real stats (for example
  `ice_failed`, `candidate_pair_failed`, `rtp_stall`).
- An RTP stall (connected but byte/packet counters stop advancing for 6 seconds)
  triggers at most one bounded ICE restart attempt per peer, subject to the
  existing restart budget (`iceRestarts < 2`), and is surfaced as an error
  (`rtp_stall`). A network change/resume resets the recovery budget but does not
  tear down a live call.

### 2.5 ICE path mapping

ICE candidate pairs parsed from WebRTC stats are mapped to media transport IDs
by candidate type and protocol:

- host/srflx/prflx over UDP → `webrtc-p2p-udp`; over TCP → `webrtc-p2p-tcp`,
- relay over UDP → `webrtc-turn-udp`; relay over TCP → `webrtc-turn-tcp`.

TURN candidates only count as usable when TURN is configured and authorized; a
failed relay observation (`relay_unavailable` / TURN allocation errors) is
reported separately.

## 3. Windows behavior

### 3.1 Transport runtime (`src/lib/transport.ts`)

- One `AdaptiveTransportManager` instance for the active session, configured
  from the endpoint and current ICE/TURN configuration.
- Records WSS observations from `src/lib/ws.ts` (open, authenticated
  response/heartbeat RTT, close/failure, timeout, server stopping), HTTPS
  observations from `src/lib/api.ts` retries/requests, and media observations
  from `src/lib/voice.ts` stats.
- Exposes diagnostics subscriptions and a `tick()`/probe loop driven by the
  store (foreground cadence, bounded timers).
- Network online/offline, sleep/resume and server recovery events are forwarded
  to the engine. A network change resets recovery budgets and triggers a probe;
  live media is kept until ICE itself reports failure/disconnect.
- Resetting the session/reset runtime clears in-flight state and subscriptions.

### 3.2 API and WebSocket fallback

- `src/lib/api.ts` adds bounded retries with jittered backoff and timeout
  overrides for idempotent GET/HEAD requests, plus transport observation
  recording. Authentication errors are not retried and preserve the existing
  auth/refresh flow. Certificate validation and TLS behavior are unchanged;
  there is no downgrade or validation bypass.
- `src/lib/ws.ts` has connection/heartbeat watchdogs, records WSS observations,
  and reconnects using the existing jittered reconnect schedule.
- When ATI selects `https` for messaging (for example WSS is unavailable or
  degraded), pending channel messages are sent via the authenticated HTTPS
  message endpoint. Each channel is strict FIFO: only the oldest pending message
  is in flight; retryable failures use bounded jittered retry while keeping the
  channel reservation, so later messages cannot overtake the failed one. Stable
  `client_id`s make retries idempotent. Direct messages likewise fall back to
  the HTTPS DM endpoint. When WSS recovers, ATI switches back to `wss` and the
  existing socket path resumes; pending messages are flushed over the selected
  path.
- Existing APIs, payloads, auth tokens and database schema are unchanged; the
  HTTPS message endpoints are the same authenticated endpoints used by the
  server.

### 3.3 Voice and screen media (`src/lib/voice.ts`)

- Uses existing WebRTC peer connections and the existing STUN/TURN configuration
  path; no new media server or port is introduced.
- Reads real `getStats()` output, maps the selected candidate pair to a media
  transport, records RTP byte/packet counters, loss, jitter, RTT and throughput
  as ATI observations only after verifying media bytes/packets.
- Keeps the existing DTLS-SRTP verification UI and behavior (`parseDtlsSrtpStats`);
  the connection intelligence layer never claims encryption or media health
  from signaling alone.
- Bounded restarts for ICE failure/disconnect and one bounded RTP-stall restart,
  with network-resume budget reset as described in section 2.4.

### 3.4 Connection Intelligence UI

`src/components/ConnectionIntelligence.tsx` (opened from Settings, styles in
`src/styles/intel.css`) displays:

- connection levels: transport, app (active messaging/presence transports) and
  media (active voice/screen transports and whether verified by RTP);
- per-service active transport, state, reason, fallback/recovery status and
  retry budget;
- a transport support matrix with explicit unsupported reasons (HTTP/2, HTTP/3,
  TURN when not configured/authorized, etc.);
- per-transport health scores, latency, jitter, packet loss, throughput,
  sample counts, failures and last observation details;
- recent connection events with category/severity filters and search;
- local path test (throwaway WebRTC `PeerConnection` ICE gathering to count
  host/srflx/prflx/relay candidates over UDP/TCP) and diagnostic report /
  event-log copy and export.

Exports are sanitized by `src/lib/privacy.ts`: IP addresses and identifiers are
masked by default; the explicit "include IP identifiers" toggle only affects
that user-initiated export. No diagnostics are uploaded automatically. The
bundle/export never includes credentials or TURN passwords.

## 4. Android behavior

The Android client mirrors the same policy in Kotlin:

- `data/Ati.kt` – engine, config defaults, capabilities, failure classification,
  scoring, state machine, probe plan and diagnostics snapshot types.
- `data/TransportRuntime.kt` – per-session runtime, endpoint/TURN capability
  sync, observation recording, diagnostics subscribers, selection callbacks,
  probe helpers and media observation helpers.
- `data/ApiClient.kt` – OkHttp-based requests with bounded jittered retries for
  idempotent GET/HEAD, timeout override, transport observations and HTTPS
  channel/DM send helpers (`sendMessageHttp`, `sendDmHttp`) plus
  `transportProbe`. Existing TLS validation/redirect restrictions are
  preserved (no silent redirects, no validation bypass).
- `data/WsClient.kt` – connect timeout, heartbeat watchdog, authenticated pong
  RTT, close/failure/timeout/server-stopping observations.
- `data/Store.kt` – creates/configures the runtime for the session, drives ATI
  tick/probes while online, handles network callbacks, publishes diagnostics
  into `State.ati`, routes channel/DM messages over WSS or HTTPS according to
  the messaging decision (same per-channel FIFO and idempotent `client_id`
  behavior as desktop), and resets runtime state on teardown.
- `voice/VoiceEngine.kt` – parses native WebRTC `getStats` candidate pairs and
  RTP counters, records verified `voice`/`screen` media observations, handles
  ICE failure/disconnect restarts and the bounded RTP-stall restart, and resets
  recovery budgets on network resume.
- `ui/ConnectionIntelDialog.kt` + `ui/ProfileScreen.kt` – Connection
  Intelligence dialog (English and Persian strings in `util/Strings.kt`)
  showing levels, service states, fallback/recovery, transport support and
  health details.

Android has no local ICE candidate path-probe screen equivalent to desktop's
throwaway `PeerConnection` probe; the dialog reports live observations and
support status. HTTP/3 and independent HTTP/2 selection are unsupported exactly
as on desktop.

## 5. Backward compatibility and safety

- No server API, database schema, wire message type, authentication token,
  invitation flow, or existing client endpoint is changed by this layer.
- No certificate validation is disabled, no TLS downgrade is introduced, and
  plaintext HTTP/WS remains limited to loopback development as before.
- The self-hosted server still listens on the same configured HTTPS/WSS port
  (default 8787) and does not bind new ports.
- No cloud deployment code is used, imported or required by these changes.
- Observation/event storage is bounded in memory; poll/timer loops stop when
  the app is not in the active session state or is torn down.
- Android release builds keep R8 minification/shrinking enabled; no new
  permissions or exported components were added for this feature.

## 6. TURN configuration and authorization

TURN remains optional and disabled by default. It becomes eligible for ATI only
when:

1. a `turn:` or `turns:` URL is present in the participant's ICE configuration
   (for example from the existing server-provided ICE list or local voice
   settings), and
2. it is not explicitly marked unauthorized (`relayAuthorized` / capability
   policy).

Default self-hosted installs have no TURN configured, so TURN transports show
`no-turn-relay-configured` and are never selected. If an operator deliberately
configures a coturn relay (see `docs/NETWORK_GUIDE.md` section 5), they are
responsible for the relay's own ports (UDP/TCP 3478, optional TLS 5349 and the
UDP relay range) and firewall/router rules. Siow itself does not open or require
those ports. `turns:` URLs are recommended when TURN control traffic must be
encrypted; media remains DTLS-SRTP end to end either way.

## 7. Validation status and limitations

Implemented and tested in this workspace:

- TypeScript typecheck and desktop production frontend builds.
- Desktop unit suites for ATI, Connection Intelligence/report/path-probe logic,
  security/privacy, ping, quality, social and download behavior (all executed
  with Node after esbuild bundling).
- Rust server integration and host/client library tests (unchanged server code,
  run to confirm integration).
- Android Kotlin compile, debug APK, signed release APK (R8) and release AAB
  builds, plus 17 JVM unit tests (`AtiUnitTest`) for the Android ATI mirror,
  parsers, ICE buffer/gathering and outbox using JUnit 4.

Not performed in this environment (must be verified by a human on hardware):

- No physical Android device or emulator test, no real mobile-network (Wi-Fi ↔
  cellular, CGNAT, strict firewall) failover test, and no real two-device
  voice/screen call on Windows + Android.
- No real public-internet WSS→HTTPS failover or TURN relay test.
- The desktop Connection Intelligence UI was verified by typecheck/build and
  unit-level export/privacy tests, not by an interactive browser automation run
  in this pass.

Operational limitations:

- A service can only fail over to a supported transport that is actually
  viable. If the endpoint is unreachable over both WSS and HTTPS, or all media
  paths fail, the UI reports `exhausted`/failed rather than claiming
  connectivity.
- If TURN is not configured/authorized, restrictive NATs that block direct
  P2P UDP and TCP will still fail media; Siow cannot create connectivity where
  no permitted path exists.
- Presence updates require a working WebSocket path to the server; the `https`
  fallback entry reflects API reachability and reconnect probing, not a new
  presence push channel.
- HTTP/2 negotiation is controlled by the OS/HTTP stack; HTTP/3 is not
  implemented.
- Support and diagnostics strings are localized in English and Persian; other
  existing languages keep their prior behavior/fallbacks.

## 8. Optional changes requiring explicit approval

The following are **not** enabled by this work and need operator approval if
desired later:

- Opening or forwarding TURN/coturn ports (UDP/TCP 3478, TCP 5349, UDP relay
  range) on the host/firewall/router.
- Any new public DNS name, reverse proxy, certificate or TLS listener change.
- Any new server-side public listening port (the server remains on the
  existing HTTPS/WSS port only).
