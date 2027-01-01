# Sound Effects & Notification Settings

Last updated: 2026-12-22

Siow's social sound layer is a local-only, synthesized Web Audio system. It
does not download or bundle audio assets, does not touch the microphone, and
never sends audio through WebRTC or the server. Existing desktop notifications
(`DesktopSettings` and the native `desktopNotify` bridge) are unchanged; the
new sound preferences live independently under `AppSettings.sounds`.

## 1. Architecture

- `src/lib/sound.ts` exports the singleton `soundManager` and the pure helpers
  `soundSettings`, `mergeSoundSettings`, `SOUND_EVENT_KEYS`,
  `DEFAULT_SOUNDS`, `voiceActivitySoundKey`.
- `SoundManager` creates its **own** `AudioContext` on first use (lazy, after a
  user gesture) and connects a master `GainNode` directly to
  `ctx.destination`. It never shares the voice engine's context, never creates a
  `MediaStreamDestination`, and never references `getUserMedia` / `RTCPeerConnection`.
- Each tone is an `OscillatorNode` + `GainNode` envelope scheduled a few
  milliseconds in the future. No external URLs, files, or copyrighted assets
  are used.
- `App.tsx` registers capture-phase `pointerdown` and `keydown` listeners that
  call `soundManager.unlock()` so browser autoplay policies are satisfied on
  the first interaction (keyboard-only users included).
- A suspended/interrupted context never queues a burst: `play()` attempts
  `resume()` and drops that event. `preview()` explicitly waits for `resume()`
  before scheduling so the first preview click still plays.
- On session start `soundManager.arm()` re-enables playback; on sign-out,
  session expiry, or connection teardown `soundManager.teardown()` marks the
  manager torn down, clears dedupe/group maps, and closes the context.
- Diagnostics: `playedCount` and `playedKeys` (last 50 keys) expose what was
  actually scheduled for tests; `isUnlocked` and `isTornDown` report state.

## 2. Events and synthesized recipes

| Key | Group | Recipe (frequency Hz, waveform, approximate duration) |
| --- | --- | --- |
| `voiceJoin` | Voice channel | 523.25 → 659.25 sine, two-note rising chime |
| `voiceLeave` | Voice channel | 440 → 349.23 sine, descending pair |
| `voiceDisconnect` | Voice channel | 329.63 → 246.94 triangle, lower hollow drop |
| `voiceReconnect` | Voice channel | 392 → 523.25 → 659.25 sine arpeggio |
| `shareStart` | Voice channel | 659.25 → 987.77 triangle |
| `shareStop` | Voice channel | 659.25 → 440 triangle |
| `selfJoin` | Own voice activity | 587.33 sine, single soft tone |
| `selfLeave` | Own voice activity | 392 sine |
| `selfDisconnect` | Own voice activity | 277.18 sine |
| `selfReconnect` | Own voice activity | 523.25 → 783.99 sine |
| `message` | Messages | 740 → 622 sine glide (short pop) |
| `mention` | Messages | 880 → 1174.66 sine, distinct two-note chime |

Tone peak gain is scaled by `tone.gain * 0.36`, and the master gain is set to
the user's volume (0–1). Durations are 0.085–0.24 s per note; tones are short
and overlap only when scheduled in sequence.

## 3. Preferences and persistence

Type shape (`src/lib/types.ts`, `AppSettings.sounds`):

```ts
interface SoundSettings {
  enabled: boolean;          // default true
  volume: number;            // default 0.6, clamped to 0..1
  respectDnd: boolean;       // default true
  events: Record<SoundEventKey, boolean>; // all true by default
}
```

- `soundSettings(settings)` normalizes missing/legacy/partial stored values
  against defaults (including out-of-range volume); `mergeSoundSettings`
  applies partial patches for `updateSoundSettings`.
- The store persists settings through the existing `tauri.saveSettings`
  bridge (localStorage key `siow.settings.v1` in a plain browser). Every
  settings change (including DND and desktop changes) calls `syncSoundPrefs`,
  which configures the manager with the normalized preferences and current DND.
- Per-user persistence is local to the device/profile and is independent of
  server permissions or roles; no server API or database change was added.

## 4. Do Not Disturb behavior

- When `respectDnd` is `true` (default) and the app's DND state is on, **all**
  sound effects are suppressed — voice, self, message and mention. There is no
  hidden exception.
- Turning `respectDnd` off lets sounds keep playing while DND stays on
  (desktop notifications still follow their existing DND logic).
- The Sounds tab always shows the live DND state (`sounds.dndActive` /
  `sounds.dndInactive`) and the status line explains suppression
  (`sounds.statusMutedByDnd`). The DND toggle in the sidebar updates the
  status live.
- `preview()` ignores `enabled`, per-event toggles and DND so a user can
  always trigger a tone from Settings; the preview still uses the current
  master volume (at volume 0 it is scheduled but inaudible).

## 5. Playback rules

### Voice activity (`voice.activity` → `handleVoiceActivity`)

- Events are deduped by `id` and monotonic `seq` before anything is shown or
  played; bots and unknown actions are ignored; only channels of kind `voice`
  are accepted. Initial `hello`/reconnect snapshots reset the baseline and
  never produce sounds or notices.
- A sound plays only if the local user is **currently joined to that voice
  channel** (`voice.joined && voice.roomChannelId === channel_id`), or for the
  local user's own event (`self` cues such as self leave/disconnect).
- Mapping: `joined → selfJoin/voiceJoin`, `left → selfLeave/voiceLeave`,
  `disconnected → selfDisconnect/voiceDisconnect`,
  `reconnected → selfReconnect/voiceReconnect`, `share_started → shareStart`,
  `share_stopped → shareStop`.
- Dedupe key `voice-activity:<event id>` (default 1.8 s window). Remote events
  are grouped by `voice-<family>:<channel_id>` so rapid bursts play once:
  join/reconnect 400 ms, leave/disconnect 900 ms, share 500 ms. Self cues are
  never grouped.
- A remote user leaving and another disconnecting within the leave window are
  intentionally heard as one leave-family cue; notices still show each event.

### Messages and mentions (`maybePlayMessageSound`)

- Only incoming messages (`msg.user.id !== me.id`), never Music Bot messages,
  never for channels in `desktop.mutedChannels`.
- Only when the message's channel is **not** the focused/visible active channel
  (`focusedOnChannel` checks active channel, `document.visibilityState === "visible"`
  and `document.hasFocus()`).
- Mentions use the `mention` key only (not `message` + `mention`); detection
  uses `msg.mentioned_user_ids` from the server.
- Dedupe key `message:<id>` with a 10-second window (duplicate `message.new`
  frames never double-play). Plain messages also share
  `messages:<channel_id>` with a 600 ms group window so a rapid burst plays one
  pop; mentions are not grouped.

## 6. Settings UI

`SettingsModal.tsx` tab order: General, Voice & Video, Notifications (desktop),
**Sounds & Notifications**, About. The tab is rendered by `SoundsTab`:

- Enable/disable all effects (`sounds-enabled`); when off, volume and per-event
  checkboxes are disabled and the status line reads `sounds.statusOff`.
- Volume slider 0–100 step 5 (`sounds-volume`) with a localized percent value
  (`aria-valuetext`); persisted as 0–1.
- DND section: `sounds-respect-dnd` checkbox, explanatory hint, and live DND
  state line (`.sound-dnd-state`).
- Event list grouped into Voice channel, Your own voice activity, and
  Messages. Each row has `data-sound-event="<key>"`, a checkbox, and a
  `.sound-preview-btn` (localized `sounds.previewAria` includes the event name).
- Restore defaults resets all sound preferences to `DEFAULT_SOUNDS` and shows
  the localized toast `sounds.restored`.
- All controls have associated labels, keyboard focus styles, and logical
  (RTL-safe) CSS in `src/styles/features.css`.

## 7. Translations

All new strings exist in both dictionaries in `src/i18n/dictionaries.ts`
(English and Persian) with identical keys, including:

- `settings.tabSounds`
- `sounds.effectsSection`, `sounds.enabled`, `sounds.enabledHint`,
  `sounds.volume`, `sounds.volumeValue`
- `sounds.dndSection`, `sounds.respectDnd`, `sounds.respectDndHint`,
  `sounds.dndActive`, `sounds.dndInactive`
- `sounds.eventsSection`, `sounds.eventsHint`, `sounds.groupVoice`,
  `sounds.groupSelf`, `sounds.groupMessages`
- `sounds.event.*` for all 12 keys
- `sounds.preview`, `sounds.previewAria`, `sounds.restoreDefaults`,
  `sounds.restored`
- `sounds.statusOff`, `sounds.statusMutedByDnd`, `sounds.statusActive`

Persian values use Persian digits for percentages via `formatNumber`.
`e2e/social.unit.mjs` checks key parity and presence, and
`e2e/security.unit.mjs` (23/23) re-checks EN/FA dictionary parity.

## 8. Tests

- `node e2e/social.unit.mjs` — sound checks **141/141** passed (defaults,
  normalization, dedupe/grouping, DND suppression, preview, teardown/arm,
  recipes/mapping, settings merging).
- `node e2e/social.e2e.mjs` — **10/10 steps passed**. The browser E2E
  instruments `AudioContext.prototype.createOscillator` (recording
  `frequency.setValueAtTime` / `exponentialRampToValueAtTime` into
  `window.__audioLog`) and asserts scheduled recipe frequencies for previews,
  message/mention sounds, DND suppression, `respectDnd` off, self join/leave,
  grouped remote joins, share start/stop, disconnect/reconnect and explicit
  leave. It also verifies the Sounds tab defaults, keyboard volume change,
  persistence across reload, restore defaults toast, disabled state, DND status
  text and localized Persian UI. No real microphone or audio device is used
  (Chromium fake media devices only; no real capture).
- `npm run typecheck` — passed (0 diagnostics).

## 9. Known limitations

- Verification is by scheduled Web Audio parameters in a headless browser, not
  by acoustically measuring speakers or OS mixer volume. Actual audibility
  depends on the system output device, browser autoplay unlock, and user
  volume.
- Browser autoplay policies require a prior user gesture before the first
  sound; events before any gesture are dropped rather than queued.
- The app uses its own DND state (`desktop.dnd`, toggled in the sidebar and
  synced natively where available); it does not query OS focus-assist modes
  directly on the web.
- Message sounds only consider the currently focused active channel; a channel
  that is visible in a background window is treated as not focused.
