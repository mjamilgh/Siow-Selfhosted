# Voice Activity, Presence & Notices

Last updated: 2026-12-22

This document covers the voice presence refinements added by the Social
Experience & Presence work: viewer-scoped `voice.activity` events, localized
activity notices, optional local sounds, and the speaking/muted/sharing/
reconnecting indicators shown in the voice room and panels. The existing voice
transport (`voice.join` / `voice.leave` / `voice.state` / `voice.share` /
`voice.signal`), single-active-room rule, Music Bot, and `voice.room` snapshots
are preserved.

## 1. Server event protocol

Implementation: `src-tauri/src/server/mod.rs` (`broadcast_voice_activity`,
`voice_join`, `voice_leave_with_reason`, `voice_snapshot_for_user`),
`src-tauri/src/server/ws.rs` (`cleanup_connection`), voice handlers.

### Event shape

```json
{
  "type": "voice.activity",
  "id": "<uuid v4>",
  "seq": 42,
  "channel_id": "<voice-channel-id>",
  "action": "joined | left | disconnected | reconnected | share_started | share_stopped",
  "user": { "id": "...", "username": "...", "display_name": "...", "avatar_color": "#..." },
  "at": 1766440000000
}
```

- `id` is a fresh UUID per event; `seq` is a process-wide monotonic counter
  (`AtomicU64`); `at` is server epoch milliseconds.
- Delivery uses `broadcast_to_channel_viewers(channel_id, event)`, so only
  connected users who currently pass `view_channel` for that voice channel
  receive the event. Users who cannot view a private voice channel never see
  its activity, notices, or members.
- Bot accounts are excluded: `broadcast_voice_activity` returns immediately for
  `siow-music-bot`, so the bot never emits join/leave/share activity.

### Action semantics

| Action | When |
| --- | --- |
| `joined` | A human joins a voice channel with no recent disconnect marker for that `(user, channel)`. |
| `left` | Explicit `voice.leave`, or removal by kick/ban; also emitted for the old room when a user switches rooms. A matching recent-disconnect marker is cleared. |
| `disconnected` | The user's last WebSocket connection drops while they are in voice (`cleanup_connection` calls `voice_leave_with_reason(user_id, "disconnected")`). A `(user, channel)` marker is stored for 30 seconds. |
| `reconnected` | A `voice.join` for the same channel within the 30-second window consumes the marker and emits `reconnected` instead of `joined`. Markers for other channels/users are pruned. |
| `share_started` | `voice.share` starts screen sharing for the user in the room. |
| `share_stopped` | Sharing stops explicitly, or the sharer leaves/disconnects/switches rooms; emitted before the corresponding `left`/`disconnected` event. |

- Reconnect window: `VOICE_RECONNECT_WINDOW = 30 s` in `mod.rs`.
- On room switch, the old room's `share_stopped` (if the user was sharing) and
  `left` events are broadcast before the new room's `joined` event.
- When the last human leaves, the room is released and Music Bot cleanup runs
  as before; the bot's removal does not produce a `voice.activity` event.

### Snapshot scoping

- `hello.voice` and `voice.room` snapshots are now built with
  `voice_snapshot_for_user(user)`: if the user cannot view the active room's
  channel, they receive an empty snapshot (`channel_id: null`, empty members)
  instead of private channel membership or sharer data.
- `voice.room` broadcasts to other users also use viewer scoping. Clients that
  are not joined still receive the snapshot when allowed, so they can see the
  room's occupants; the activity stream remains viewer-scoped.

## 2. Client handling

Implementation: `src/lib/store.ts` (`handleVoiceActivity`,
`resetVoiceActivityBaseline`, `handleWsEvent` voice branches),
`src/components/VoiceActivityNotices.tsx`, `VoiceRoomView.tsx`,
`VoicePanel.tsx`.

- **Dedupe/order:** `voiceSeenIds` (bounded to 400 ids) drops duplicate `id`s;
  `lastVoiceSeq` drops events with `seq <= lastVoiceSeq` when `seq > 0`. The
  baseline resets on every `hello` snapshot (including reconnects), and
  snapshots themselves never generate notices or sounds. Malformed events,
  unknown actions, bots, and non-voice channels are ignored.
- **Notices:** each accepted event appends a local `VoiceNotice` to
  `voiceNotices[channelId]` (max 4 per channel) and schedules removal after
  6.5 seconds. Notices are not persisted and are never replayed from a
  snapshot. `VoiceActivityNotices` renders them with `role="status"`,
  `aria-live="polite"`, `data-testid="voice-notices"` and
  `.voice-notice[data-action]`; self events get `.is-self`.
- **Placement:** full notices appear at the top of the voice stage in
  `VoiceRoomView`; a compact single-line version appears in the connected
  `VoicePanel` (sidebar).
- **Localized text:** `voice.notice.joined`, `.left`, `.disconnected`,
  `.reconnected`, `.share_started`, `.share_stopped` with `{name}` and
  `{channel}` (channel label localized via `channelLabel`). Messages use the
  current display name with username fallback; the text element uses
  `dir="auto"` so Persian names and RTL layout render correctly.
- **Sounds:** see `docs/SOUND_NOTIFICATIONS.md`. A remote event plays a sound
  only when the local user is joined to that same voice channel; self cues play
  for the local user's own leave/disconnect/reconnect transitions even after
  the local room state clears. Dedupe uses the event id; rapid remote events
  are grouped (join/reconnect 400 ms, leave/disconnect 900 ms, share 500 ms).

## 3. Presence UI

- **Voice room tiles** (`VoiceRoomView.tsx`): each member tile
  (`.voice-member-tile`) shows avatar, display name, `You`/bot tags, and chips
  for muted (`.voice-chip.danger`), deafened (`.voice-chip.danger`), screen
  sharing (`.voice-chip.accent`) and Music Bot playback state
  (`.voice-chip.music`). Remote peers show their connection state
  (`.peer-state.peer-<state>`) and encryption status as before; errors offer
  Retry.
- **Speaking indicators:** a member is marked `speaking` on the tile
  (`.voice-member-tile.speaking`) and avatar ring only when the local voice
  analyser reports speech **and** the peer is connected (or it is the local
  user). The compact `VoicePanel` member list and the right-hand
  `MembersSidebar` rows/avatars show the same speaking state; the sidebar also
  shows muted state for members in voice. Indicators are driven by real audio
  levels, not simulated.
- **Sidebar VoicePanel:** while joined, shows connected members with speaking
  highlights, sharing badges, compact notices, mute/deafen/share/leave controls
  and existing screen-share conflict handling.
- **Music Bot:** continues to appear as a bot member with playback status; it
  is excluded from activity notices and sounds.

## 4. Security and privacy

- Every event is viewer-scoped at broadcast time using the same
  `view_channel` permission check as other channel broadcasts; no private
  voice channel identifiers or members leak through snapshots, activity
  events, or notices.
- Voice state remains in memory on the server; activity events are ephemeral
  and not persisted to SQLite or the audit log.
- Identity in `voice.activity` comes from the server's `UserBrief` for the
  authenticated socket user; no client-supplied identity is trusted.
- Local sound playback never touches the microphone or WebRTC streams.

## 5. Tests

- `npm run test:server` — **14 passed, 0 failed**, including
  `voice_activity_events_scoping_reconnect_and_disconnect`:
  viewer-scoped events (non-viewers receive nothing), bot exclusion, join /
  share_started / share_stopped, explicit leave vs. last-socket disconnect
  (`disconnected` + 30 s reconnect → `reconnected`), scoped `hello.voice` /
  `voice.room` snapshots, and monotonic `seq` / unique `id`.
- `node e2e/social.unit.mjs` — sound **141/141** and i18n **105/105** checks
  include voice action→sound mapping, grouping/dedupe rules, Persian notice
  strings and dictionary parity.
- `node e2e/social.e2e.mjs` — **10/10 steps passed**:
  - self join and leave sounds (`selfJoin`, `selfLeave`) with room tiles;
  - two rapid remote joins produce two notices but one grouped `voiceJoin`
    sound;
  - muted chip and sharing chip presence;
  - remote share start/stop notices + sounds in English and Persian;
  - explicit leave notice + `voiceLeave` sound;
  - WebSocket drop notice (`disconnected`) + `voiceDisconnect` sound;
  - reconnect within the window notice (`reconnected`) + `voiceReconnect`
    sound;
  - no voice sound when the local user is not in the room, while notices still
    appear.
  - Remote participants are driven with a real authenticated raw WebSocket
    client rather than real screen capture/WebRTC; Chromium uses fake media
    devices for the local UI join. No real microphone or screen capture is used.

## 6. Known limitations

- Reconnect markers and activity `seq` live in server memory only; a server
  restart loses recent-disconnect state and restarts `seq` (clients also reset
  their baseline on the new `hello`).
- Activity notices are transient by design (6.5 s, max 4 per channel) and are
  not part of message history, search, or the Inbox.
- The reconnect window is fixed at 30 seconds; reconnecting after that is
  reported as a fresh `joined`.
- E2E verifies scheduled sound parameters and UI state; real acoustic output
  and real multi-peer WebRTC media are outside its scope (voice transport
  itself is covered by existing server/voice tests and prior voice E2E work).
