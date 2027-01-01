//! Server-hosted music sessions: queue/playback state machine, HTTP/ICY source
//! lifecycle, Opus playout and channel-scoped realtime events.
//!
//! Locking order (never reversed): `action_lock` -> `emit_lock` -> state locks
//! (`sessions`, `session.inner`, `revisions`, `prefs`). The `voice` lock is
//! never held while acquiring `emit_lock` or while calling into this module
//! from the voice helpers; `snapshot` does not touch the voice lock.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use url::Url;

use super::models::*;
use super::music_audio::{
    spawn_audio_pipeline, AudioNotice, FRAMES_PER_BLOCK, PCM_QUEUE_BLOCKS, SAMPLE_RATE,
};
use super::music_bot::{opus_sample, BotPeers};
use super::music_i18n::{source_error, t, BotLang};
use super::music_providers::{
    LicenseKind, SearchCandidate, SearchKind, SearchLookupError, SearchOutcome, SearchStore,
    DEFAULT_SEARCH_TTL,
};
use super::music_url::{
    build_music_client, open_music_stream, validate_music_url, MusicSourceError, OpenedStream,
};
use super::permissions;
use super::{AppState, VoiceMemberState};

pub const MAX_QUEUE_ITEMS: usize = 50;
const MAX_HISTORY_ITEMS: usize = 50;
const MAX_TITLE_CHARS: usize = 160;
const MAX_URL_ACTION_LEN: usize = 2048;
const DEFAULT_VOLUME: u8 = 80;
const NOTICE_CHANNEL_CAPACITY: usize = 32;

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Persists a Siow Music bot reply as a real chat message in `channel_id` and
/// broadcasts `message.new` to everyone who can view the channel. Text
/// channels additionally get unread counters updated; voice-channel bot
/// messages never touch unread state.
pub fn post_bot_reply(state: &Arc<AppState>, channel_id: &str, content: &str) -> bool {
    let Some(channel) = state.db.channel_by_id(channel_id).ok().flatten() else {
        return false;
    };
    match state.db.create_bot_message(channel_id, content) {
        Ok(msg) => {
            let evt = json!({"type": "message.new", "message": msg});
            state.broadcast_to_channel_viewers(channel_id, &evt);
            if channel.kind == "text" {
                state.broadcast_unread_to_viewers(channel_id, Some(msg.id), Some(&msg));
            }
            true
        }
        Err(_) => {
            tracing::warn!("music bot reply could not be stored");
            false
        }
    }
}

#[derive(Debug, Clone)]
pub struct MusicActionError {
    /// "forbidden" | "not_found" | "invalid" | "conflict" | "limit" | "internal"
    pub kind: &'static str,
    pub code: String,
    pub message: String,
    /// Optional limit (e.g. queue size) for localized error templates.
    pub limit: Option<usize>,
}

impl MusicActionError {
    fn new(kind: &'static str, code: &str, message: impl Into<String>) -> Self {
        Self {
            kind,
            code: code.to_string(),
            message: message.into(),
            limit: None,
        }
    }
    fn with_limit(mut self, limit: usize) -> Self {
        self.limit = Some(limit);
        self
    }
    fn forbidden(_manage: bool) -> Self {
        Self::new(
            "forbidden",
            "forbidden",
            "you do not have permission to use music in this channel",
        )
    }
    fn not_found(code: &str, message: &str) -> Self {
        Self::new("not_found", code, message)
    }
    fn invalid(message: impl Into<String>) -> Self {
        Self::new("invalid", "invalid_request", message)
    }
    fn conflict(code: &str, message: &str) -> Self {
        Self::new("conflict", code, message)
    }
    fn internal() -> Self {
        Self::new("internal", "internal_error", "internal server error")
    }
    pub(crate) fn from_code(kind: &'static str, code: &str, message: impl Into<String>) -> Self {
        Self::new(kind, code, message)
    }
}

/// Action parameters accepted from WebSocket messages and the REST mirror.
#[derive(Debug, Clone, Default)]
pub struct MusicActionParams {
    pub channel_id: String,
    pub url: Option<String>,
    pub track_id: Option<String>,
    pub volume: Option<i64>,
    pub mode: Option<String>,
    pub enabled: Option<bool>,
}

impl MusicActionParams {
    pub fn from_value(value: &Value) -> Self {
        Self {
            channel_id: value
                .get("channel_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string(),
            url: value.get("url").and_then(|v| v.as_str()).map(|s| s.to_string()),
            track_id: value
                .get("track_id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            volume: value.get("volume").and_then(|v| v.as_i64()),
            mode: value.get("mode").and_then(|v| v.as_str()).map(|s| s.to_string()),
            enabled: value.get("enabled").and_then(|v| v.as_bool()),
        }
    }
}

#[derive(Clone)]
struct ChannelPrefs {
    volume: u8,
    shuffle: bool,
    repeat: &'static str,
}

impl Default for ChannelPrefs {
    fn default() -> Self {
        Self {
            volume: DEFAULT_VOLUME,
            shuffle: false,
            repeat: "off",
        }
    }
}

/// Lightweight public view of a track for bot chat replies and command
/// results. Provider is stored as an id and localized when rendered.
#[derive(Debug, Clone)]
pub struct TrackBrief {
    pub title: String,
    pub artist: String,
    pub duration_ms: Option<u64>,
    pub provider: Option<String>,
    pub license: Option<String>,
    pub license_url: Option<String>,
    pub license_kind: LicenseKind,
    pub is_radio: bool,
}

/// Parameters for a track created by a chat command or provider search result.
#[derive(Debug, Clone)]
pub struct CommandTrackRequest {
    pub url: String,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub artwork: Option<String>,
    pub duration_ms: Option<u64>,
    pub provider: Option<String>,
    pub license: Option<String>,
    pub license_url: Option<String>,
    pub license_kind: LicenseKind,
    pub source: &'static str,
    pub lang: BotLang,
    /// Chat channel where playback confirmations/errors for this track are
    /// posted. Chat commands set this to the channel the command was typed in;
    /// when absent the bot falls back to the voice channel.
    pub reply_channel: Option<String>,
}

/// Outcome of enqueueing a track through a chat command.
#[derive(Debug, Clone)]
pub enum EnqueueOutcome {
    Started(TrackBrief),
    Queued { position: usize, track: TrackBrief },
}

#[derive(Debug, Clone)]
pub struct QueueView {
    pub status: String,
    pub current: Option<TrackBrief>,
    pub queue: Vec<TrackBrief>,
    pub volume: u8,
    pub shuffle: bool,
    pub repeat: String,
}

#[derive(Debug, Clone)]
pub struct NowPlayingView {
    pub status: String,
    pub current: Option<TrackBrief>,
    pub queue_len: usize,
    pub volume: u8,
}

#[derive(Clone)]
struct TrackEntry {
    id: String,
    url: Url,
    title: String,
    artist: String,
    artwork: Option<String>,
    duration_ms: Option<u64>,
    is_live: bool,
    source: &'static str,
    requested_by: UserBrief,
    title_is_hint: bool,
    provider: Option<String>,
    license: Option<String>,
    license_url: Option<String>,
    license_kind: LicenseKind,
    lang: BotLang,
    reply_channel: Option<String>,
}

impl TrackEntry {
    fn new(url: Url, requested_by: UserBrief) -> Self {
        Self {
            id: format!("trk-{}", uuid::Uuid::new_v4().simple()),
            title: title_hint(&url),
            title_is_hint: true,
            url,
            artist: String::new(),
            artwork: None,
            duration_ms: None,
            is_live: false,
            source: "direct",
            requested_by,
            provider: Some("direct".into()),
            license: None,
            license_url: None,
            license_kind: LicenseKind::DirectUnverified,
            lang: BotLang::En,
            reply_channel: None,
        }
    }

    fn apply_request(&mut self, req: CommandTrackRequest) {
        self.title_is_hint = req.title.as_deref().map(|t| t.trim().is_empty()).unwrap_or(true);
        if let Some(title) = req.title.filter(|t| !t.trim().is_empty()) {
            self.title = clean_meta_text(&title, MAX_TITLE_CHARS);
        }
        self.artist = req
            .artist
            .map(|a| clean_meta_text(&a, MAX_TITLE_CHARS))
            .unwrap_or_default();
        self.artwork = req.artwork.filter(|a| !a.is_empty());
        self.duration_ms = req.duration_ms.filter(|d| *d > 0);
        self.provider = req.provider;
        self.license = req.license.map(|l| clean_meta_text(&l, 120));
        self.license_url = req.license_url.filter(|u| !u.is_empty() && u.len() <= MAX_URL_ACTION_LEN);
        self.license_kind = req.license_kind;
        self.source = req.source;
        self.lang = req.lang;
        self.reply_channel = req
            .reply_channel
            .map(|c| c.trim().to_string())
            .filter(|c| !c.is_empty());
    }

    fn brief(&self) -> TrackBrief {
        TrackBrief {
            title: self.title.clone(),
            artist: self.artist.clone(),
            duration_ms: self.duration_ms,
            provider: self.provider.clone(),
            license: self.license.clone(),
            license_url: self.license_url.clone(),
            license_kind: self.license_kind,
            is_radio: self.is_radio(),
        }
    }

    fn is_radio(&self) -> bool {
        self.source == "radio" || self.license_kind == LicenseKind::RadioUnverified || self.is_live
    }

    fn dto_license(&self) -> Option<String> {
        match self.license_kind {
            // Only explicitly verified catalog licenses are exposed as a
            // license label on the shared state DTO; radio/direct streams are
            // never presented as verified or licensed.
            LicenseKind::Verified => self.license.clone(),
            LicenseKind::RadioUnverified | LicenseKind::DirectUnverified => None,
        }
    }

    fn to_dto(&self) -> MusicTrackDto {
        MusicTrackDto {
            id: self.id.clone(),
            title: self.title.clone(),
            artist: self.artist.clone(),
            artwork: self.artwork.clone(),
            duration_ms: self.duration_ms,
            is_live: self.is_live,
            source: self.source.to_string(),
            requested_by: self.requested_by.clone(),
            provider: self.provider.clone(),
            license: self.dto_license(),
            license_url: self.license_url.clone(),
        }
    }
}

/// Renders a [`TrackBrief`] with localized provider and license annotations.
pub fn track_brief_text(lang: BotLang, brief: &TrackBrief) -> String {
    let provider = brief
        .provider
        .as_deref()
        .map(|id| super::music_i18n::provider_display(lang, id));
    let license = match brief.license_kind {
        LicenseKind::Verified => brief.license.clone(),
        LicenseKind::RadioUnverified => Some(t(lang, "label.radio_license", &[])),
        LicenseKind::DirectUnverified => Some(t(lang, "label.direct_license", &[])),
    };
    super::music_i18n::format_track(
        lang,
        &brief.title,
        &brief.artist,
        provider.as_deref(),
        license.as_deref(),
        brief.license_url.as_deref(),
        brief.duration_ms,
    )
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn title_hint(url: &Url) -> String {
    let segment = url
        .path_segments()
        .and_then(|mut segs| segs.next_back())
        .unwrap_or("");
    let decoded = percent_decode(segment);
    let stem = match decoded.rfind('.') {
        Some(i) if i > 0 => &decoded[..i],
        _ => decoded.as_str(),
    };
    let cleaned: String = stem
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_TITLE_CHARS)
        .collect();
    cleaned.trim().to_string()
}

fn clean_meta_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if out.chars().count() >= max_chars {
            break;
        }
        if ch == '\0' {
            continue;
        }
        out.push(if ch.is_control() { ' ' } else { ch });
    }
    out.trim().to_string()
}

struct TrackControl {
    paused: AtomicBool,
    volume: AtomicU8,
    position_ms: AtomicU64,
    has_played: AtomicBool,
    cancel: CancellationToken,
    resume: Notify,
}

impl TrackControl {
    fn new(volume: u8) -> Arc<Self> {
        Arc::new(Self {
            paused: AtomicBool::new(false),
            volume: AtomicU8::new(volume),
            position_ms: AtomicU64::new(0),
            has_played: AtomicBool::new(false),
            cancel: CancellationToken::new(),
            resume: Notify::new(),
        })
    }
}

struct SessionInner {
    status: &'static str,
    current: Option<TrackEntry>,
    queue: VecDeque<TrackEntry>,
    history: VecDeque<TrackEntry>,
    volume: u8,
    shuffle: bool,
    repeat: &'static str,
    error: Option<MusicErrorDto>,
    updated_at: i64,
    generation: u64,
}

struct Session {
    channel_id: String,
    bot: Arc<BotPeers>,
    inner: Mutex<SessionInner>,
    control: Mutex<Option<Arc<TrackControl>>>,
    task: Mutex<Option<JoinHandle<()>>>,
    listeners: std::sync::atomic::AtomicUsize,
}

impl Session {
    fn current_control(&self) -> Option<Arc<TrackControl>> {
        self.control.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn take_task(&self) -> Option<JoinHandle<()>> {
        self.task.lock().unwrap_or_else(|e| e.into_inner()).take()
    }
}

/// Stops the current track task (if any) and returns its control token.
fn cancel_current(session: &Session) -> Option<Arc<TrackControl>> {
    let control = session.control.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(ctrl) = &control {
        ctrl.cancel.cancel();
        ctrl.resume.notify_one();
    }
    if let Some(handle) = session.take_task() {
        handle.abort();
    }
    control
}

type ListenerCallback = Arc<dyn Fn(usize) + Send + Sync>;

pub struct MusicManager {
    client: Result<reqwest::Client, MusicSourceError>,
    options: MusicOptions,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    prefs: Mutex<HashMap<String, ChannelPrefs>>,
    revisions: Mutex<HashMap<String, u64>>,
    action_lock: Mutex<()>,
    emit_lock: Mutex<()>,
    searches: Mutex<SearchStore>,
    search_ttl: Duration,
    weak_state: OnceLock<Weak<AppState>>,
}

impl MusicManager {
    pub fn new(options: MusicOptions) -> Arc<Self> {
        let client = build_music_client(&options);
        let search_ttl = options
            .test_hooks
            .search_ttl_ms
            .map(Duration::from_millis)
            .unwrap_or(DEFAULT_SEARCH_TTL);
        Arc::new(Self {
            client,
            options,
            sessions: Mutex::new(HashMap::new()),
            prefs: Mutex::new(HashMap::new()),
            revisions: Mutex::new(HashMap::new()),
            action_lock: Mutex::new(()),
            emit_lock: Mutex::new(()),
            searches: Mutex::new(SearchStore::default()),
            search_ttl,
            weak_state: OnceLock::new(),
        })
    }

    // ------------------------------------------------------- provider search

    pub fn search_ttl(&self) -> Duration {
        self.search_ttl
    }

    pub fn search_ttl_minutes(&self) -> u64 {
        let secs = self.search_ttl.as_secs();
        secs.div_ceil(60).max(1)
    }

    pub fn search_client(&self) -> Option<reqwest::Client> {
        self.client.as_ref().ok().cloned()
    }

    pub async fn run_provider_search(&self, query: &str, kind: SearchKind) -> SearchOutcome {
        let client = self.search_client();
        super::music_providers::run_search(&self.options, client.as_ref(), query, kind).await
    }

    pub fn store_search_results(
        &self,
        user_id: &str,
        channel_id: &str,
        candidates: Vec<SearchCandidate>,
    ) {
        let mut store = self.searches.lock().unwrap_or_else(|e| e.into_inner());
        store.store(
            user_id,
            channel_id,
            candidates,
            self.search_ttl,
            Instant::now(),
        );
    }

    pub fn lookup_search_result(
        &self,
        user_id: &str,
        channel_id: &str,
        index: u64,
    ) -> Result<SearchCandidate, SearchLookupError> {
        let mut store = self.searches.lock().unwrap_or_else(|e| e.into_inner());
        store.lookup(user_id, channel_id, index, self.search_ttl, Instant::now())
    }

    /// Active session channel ids (used for command target resolution).
    pub fn session_channels(&self) -> Vec<String> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .keys()
            .cloned()
            .collect()
    }

    fn purge_channel_searches(&self, channel_id: &str) {
        self.searches
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove_channel(channel_id);
    }

    pub fn attach_state(&self, weak: Weak<AppState>) {
        let _ = self.weak_state.set(weak);
    }

    pub fn options(&self) -> &MusicOptions {
        &self.options
    }

    pub fn session_count(&self) -> usize {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .len()
    }

    // ------------------------------------------------------------ revisions

    fn bump_revision(&self, channel_id: &str) -> u64 {
        let mut revs = self.revisions.lock().unwrap_or_else(|e| e.into_inner());
        let entry = revs.entry(channel_id.to_string()).or_insert(0);
        *entry = entry.saturating_add(1);
        *entry
    }

    fn current_revision(&self, channel_id: &str) -> u64 {
        self.revisions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(channel_id)
            .copied()
            .unwrap_or(0)
    }

    fn prefs_for(&self, channel_id: &str) -> ChannelPrefs {
        self.prefs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(channel_id)
            .cloned()
            .unwrap_or_default()
    }

    fn update_prefs<F: FnOnce(&mut ChannelPrefs)>(&self, channel_id: &str, f: F) {
        let mut prefs = self.prefs.lock().unwrap_or_else(|e| e.into_inner());
        let entry = prefs.entry(channel_id.to_string()).or_default();
        f(entry);
    }

    fn session(&self, channel_id: &str) -> Option<Arc<Session>> {
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(channel_id)
            .cloned()
    }

    // ------------------------------------------------------------- snapshot

    fn snapshot(&self, channel_id: &str, revision: u64) -> MusicStateDto {
        let session = self.session(channel_id);
        let now = now_ms();
        match session {
            Some(session) => {
                let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                let control = session.current_control();
                let position_ms = match (&inner.current, &control) {
                    (Some(_), Some(ctrl)) => {
                        let pos = ctrl.position_ms.load(Ordering::SeqCst);
                        match inner.current.as_ref().and_then(|t| t.duration_ms) {
                            Some(dur) if !inner.current.as_ref().map(|t| t.is_live).unwrap_or(false) => {
                                pos.min(dur)
                            }
                            _ => pos,
                        }
                    }
                    _ => 0,
                };
                MusicStateDto {
                    channel_id: channel_id.to_string(),
                    revision,
                    active: true,
                    bot: music_bot_user(),
                    status: inner.status.to_string(),
                    current_track: inner.current.as_ref().map(|t| t.to_dto()),
                    position_ms,
                    position_updated_at: now,
                    queue: inner.queue.iter().map(|t| t.to_dto()).collect(),
                    volume: inner.volume,
                    shuffle: inner.shuffle,
                    repeat: inner.repeat.to_string(),
                    listeners: session.listeners.load(Ordering::SeqCst),
                    error: inner.error.clone(),
                    updated_at: inner.updated_at,
                }
            }
            None => {
                let prefs = self.prefs_for(channel_id);
                MusicStateDto {
                    channel_id: channel_id.to_string(),
                    revision,
                    active: false,
                    bot: music_bot_user(),
                    status: "idle".to_string(),
                    current_track: None,
                    position_ms: 0,
                    position_updated_at: now,
                    queue: Vec::new(),
                    volume: prefs.volume,
                    shuffle: prefs.shuffle,
                    repeat: prefs.repeat.to_string(),
                    listeners: 0,
                    error: None,
                    updated_at: now,
                }
            }
        }
    }

    /// Caller must hold `emit_lock`. Never acquires `action_lock`.
    fn write_event(&self, state: &Arc<AppState>, channel_id: &str, kind: &str, extras: Value) {
        let revision = self.bump_revision(channel_id);
        let snapshot = self.snapshot(channel_id, revision);
        let mut event = json!({
            "type": kind,
            "channel_id": channel_id,
            "revision": revision,
            "state": snapshot,
        });
        if let (Some(obj), Some(extra)) = (event.as_object_mut(), extras.as_object()) {
            for (k, v) in extra {
                obj.insert(k.clone(), v.clone());
            }
        }
        state.broadcast_music(channel_id, &event);
    }

    fn emit_event(&self, state: &Arc<AppState>, channel_id: &str, kind: &str, extras: Value) {
        let _guard = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.write_event(state, channel_id, kind, extras);
    }

    /// Current snapshot for queries (no revision bump).
    pub fn current_state(&self, channel_id: &str) -> MusicStateDto {
        let _guard = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        let revision = self.current_revision(channel_id);
        self.snapshot(channel_id, revision)
    }

    /// Initial `hello.music.channels` map with active sessions visible to the user.
    pub fn hello_music_for_user(&self, state: &AppState, user: &UserRow) -> Value {
        let ids: Vec<String> = {
            let sessions = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            sessions.keys().cloned().collect()
        };
        let mut channels = serde_json::Map::new();
        for channel_id in ids {
            let visible = permissions::channel_allowed(
                &state.db,
                user,
                &channel_id,
                permissions::CH_VIEW,
            )
            .unwrap_or(false)
                && permissions::channel_allowed(
                    &state.db,
                    user,
                    &channel_id,
                    permissions::CH_USE_MUSIC,
                )
                .unwrap_or(false);
            if !visible {
                continue;
            }
            let dto = self.current_state(&channel_id);
            if let Ok(value) = serde_json::to_value(dto) {
                channels.insert(channel_id, value);
            }
        }
        json!({ "channels": channels })
    }

    fn require_channel(
        &self,
        state: &AppState,
        user: &UserRow,
        channel_id: &str,
        perm: &str,
    ) -> Result<(), MusicActionError> {
        if channel_id.is_empty() {
            return Err(MusicActionError::invalid("channel_id is required"));
        }
        let channel = state
            .db
            .channel_by_id(channel_id)
            .map_err(|_| MusicActionError::internal())?
            .ok_or_else(|| MusicActionError::not_found("channel_not_found", "voice channel not found"))?;
        if channel.kind != "voice" {
            return Err(MusicActionError::not_found(
                "channel_not_found",
                "music is only available in voice channels",
            ));
        }
        if !permissions::channel_allowed(&state.db, user, channel_id, permissions::CH_VIEW)
            .unwrap_or(false)
        {
            return Err(MusicActionError::forbidden(false));
        }
        if !permissions::channel_allowed(&state.db, user, channel_id, perm).unwrap_or(false) {
            return Err(MusicActionError::forbidden(false));
        }
        Ok(())
    }

    // --------------------------------------------------------- session I/O

    /// Builds the listener callback for a new session's bot peers.
    fn listener_callback(&self, channel_id: &str) -> ListenerCallback {
        let weak = self.weak_state.get().cloned();
        let cid = channel_id.to_string();
        Arc::new(move |count: usize| {
            if let Some(weak) = &weak {
                if let Some(state) = weak.upgrade() {
                    state.music.on_listeners_changed(&state, &cid, count);
                }
            }
        })
    }

    fn on_listeners_changed(&self, state: &Arc<AppState>, channel_id: &str, count: usize) {
        let Some(session) = self.session(channel_id) else {
            return;
        };
        session.listeners.store(count, Ordering::SeqCst);
        self.emit_event(state, channel_id, "music.state", json!({ "listeners": count }));
    }
}

// ---------------------------------------------------------------- voice glue

pub(crate) fn is_bot(user_id: &str) -> bool {
    user_id == MUSIC_BOT_ID
}

pub(crate) fn human_member_count(members: &HashMap<String, VoiceMemberState>) -> usize {
    members.keys().filter(|id| !is_bot(id)).count()
}

impl AppState {
    /// Number of human participants in the voice room (the music bot excluded).
    pub fn voice_human_count(&self) -> usize {
        let voice = self.voice.lock().unwrap_or_else(|e| e.into_inner());
        human_member_count(&voice.members)
    }

    /// If the bot sits alone in a different room, removes it and returns that
    /// channel id so its music session can be stopped after the lock is released.
    pub(crate) fn take_bot_only_room_for_join(&self, channel_id: &str) -> Option<String> {
        let mut voice = self.voice.lock().unwrap_or_else(|e| e.into_inner());
        let existing = voice.channel_id.clone()?;
        if existing != channel_id
            && voice.members.len() == 1
            && voice.members.contains_key(MUSIC_BOT_ID)
        {
            voice.members.remove(MUSIC_BOT_ID);
            voice.channel_id = None;
            Some(existing)
        } else {
            None
        }
    }

}

// -------------------------------------------------------------- public API

/// Query the music state for a channel (requires `use_music`; the channel must
/// exist and be visible to the user). Returns the inactive snapshot when no
/// session is active.
pub fn query_state(
    state: &Arc<AppState>,
    user: &UserRow,
    channel_id: &str,
) -> Result<MusicStateDto, MusicActionError> {
    state
        .music
        .require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
    Ok(state.music.current_state(channel_id))
}

/// Dispatch a music action from WebSocket or the REST mirror. All validation
/// (channel, permissions, URL, limits) happens here on the server.
pub fn perform_action(
    state: &Arc<AppState>,
    user: &UserRow,
    action: &str,
    params: MusicActionParams,
) -> Result<(), MusicActionError> {
    let _action = state
        .music
        .action_lock
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    state.music.execute_action(state, user, action, params)
}

impl MusicManager {
    fn execute_action(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        action: &str,
        params: MusicActionParams,
    ) -> Result<(), MusicActionError> {
        let cid = params.channel_id.clone();
        match action {
            "music.play" | "music.next" | "music.queue_add" => {
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                let raw = match params.url.as_deref() {
                    Some(u) if !u.trim().is_empty() => u,
                    _ => return Err(MusicActionError::invalid("a URL is required")),
                };
                if raw.len() > MAX_URL_ACTION_LEN {
                    return Err(MusicActionError::invalid("the URL is too long"));
                }
                let url = validate_music_url(raw, &self.options)
                    .map_err(|e| MusicActionError::new("invalid", e.code, e.message))?;
                let track = TrackEntry::new(url, user.brief());
                if let Some(session) = self.session(&cid) {
                    let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                    // Reject duplicate entries: the same URL cannot be current
                    // and queued more than once at a time.
                    let duplicate = inner
                        .current
                        .as_ref()
                        .map(|t| t.url == track.url)
                        .unwrap_or(false)
                        || inner.queue.iter().any(|t| t.url == track.url);
                    if duplicate {
                        return Err(MusicActionError::new(
                            "invalid",
                            "duplicate_track",
                            "this track is already playing or in the queue",
                        ));
                    }
                    if action != "music.play"
                        && inner.current.is_some()
                        && inner.queue.len() >= MAX_QUEUE_ITEMS
                    {
                        return Err(MusicActionError::new(
                            "limit",
                            "queue_full",
                            format!("the queue is full (maximum {MAX_QUEUE_ITEMS} tracks)"),
                        ));
                    }
                }
                let (session, _created) = self.ensure_session(state, &cid)?;
                match action {
                    "music.play" => self.action_play(state, &session, track),
                    "music.next" => self.action_next(state, &session, track),
                    _ => self.action_queue_add(state, &session, track),
                }
            }
            "music.join" => {
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                let _ = self.ensure_session(state, &cid)?;
                Ok(())
            }
            "music.pause" | "music.resume" | "music.skip" => {
                // Ordinary playback controls only need channel access + use_music.
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                let session = self.require_session(&cid)?;
                match action {
                    "music.pause" => self.action_pause(state, &session),
                    "music.resume" => self.action_resume(state, &session),
                    _ => self.action_skip(state, &session),
                }
            }
            "music.leave" => {
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                self.end_session_locked(state, &cid, "left", false);
                Ok(())
            }
            "music.stop" => {
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                self.end_session_locked(state, &cid, "stopped", true);
                Ok(())
            }
            "music.clear" => {
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                let session = self.require_session(&cid)?;
                {
                    let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                    inner.queue.clear();
                    inner.history.clear();
                    inner.updated_at = now_ms();
                }
                let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
                self.write_event(state, &cid, "music.queue.updated", json!({}));
                Ok(())
            }
            "music.remove" => {
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                let track_id = params.track_id.as_deref().unwrap_or("");
                if track_id.is_empty() {
                    return Err(MusicActionError::invalid("track_id is required"));
                }
                let session = self.require_session(&cid)?;
                {
                    let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(idx) = inner.queue.iter().position(|t| t.id == track_id) else {
                        return Err(MusicActionError::not_found(
                            "track_not_found",
                            "track not found in queue",
                        ));
                    };
                    inner.queue.remove(idx);
                    inner.updated_at = now_ms();
                }
                let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
                self.write_event(state, &cid, "music.queue.updated", json!({}));
                Ok(())
            }
            "music.volume" => {
                // Server-side volume is shared by every listener.
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                let volume = params
                    .volume
                    .ok_or_else(|| MusicActionError::invalid("volume is required"))?;
                if !(0..=100).contains(&volume) {
                    return Err(MusicActionError::invalid("volume must be between 0 and 100"));
                }
                self.set_volume_locked(state, &cid, volume as u8);
                Ok(())
            }
            "music.shuffle" => {
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                let session = self.require_session(&cid)?;
                let _ = self.set_shuffle_locked(state, &cid, &session, params.enabled);
                Ok(())
            }
            "music.repeat" => {
                self.require_channel(state, user, &cid, permissions::CH_USE_MUSIC)?;
                let session = self.require_session(&cid)?;
                let mode: &'static str = match params.mode.as_deref() {
                    Some("off") => "off",
                    Some("one") => "one",
                    Some("all") => "all",
                    _ => return Err(MusicActionError::invalid("repeat mode must be off, one or all")),
                };
                self.set_repeat_locked(state, &cid, &session, mode);
                Ok(())
            }
            _ => Err(MusicActionError::invalid("unknown music action")),
        }
    }

    // ------------------------------------------------ command-level helpers

    fn set_volume_locked(&self, state: &Arc<AppState>, channel_id: &str, volume: u8) {
        self.update_prefs(channel_id, |p| p.volume = volume);
        if let Some(session) = self.session(channel_id) {
            if let Some(ctrl) = session.current_control() {
                ctrl.volume.store(volume, Ordering::SeqCst);
            }
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.volume = volume;
            inner.updated_at = now_ms();
        }
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.write_event(
            state,
            channel_id,
            "music.volume.updated",
            json!({ "volume": volume }),
        );
    }

    fn set_shuffle_locked(
        &self,
        state: &Arc<AppState>,
        channel_id: &str,
        session: &Arc<Session>,
        enabled: Option<bool>,
    ) -> bool {
        let new_value;
        {
            use rand::seq::SliceRandom;
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            let target = enabled.unwrap_or(!inner.shuffle);
            inner.shuffle = target;
            if target {
                let mut items: Vec<TrackEntry> = inner.queue.drain(..).collect();
                let mut rng = rand::thread_rng();
                items.shuffle(&mut rng);
                inner.queue.extend(items);
            }
            inner.updated_at = now_ms();
            new_value = target;
        }
        self.update_prefs(channel_id, |p| p.shuffle = new_value);
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.write_event(
            state,
            channel_id,
            "music.queue.updated",
            json!({ "shuffle": new_value }),
        );
        new_value
    }

    fn set_repeat_locked(
        &self,
        state: &Arc<AppState>,
        channel_id: &str,
        session: &Arc<Session>,
        mode: &'static str,
    ) {
        {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.repeat = mode;
            inner.updated_at = now_ms();
        }
        self.update_prefs(channel_id, |p| p.repeat = mode);
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.write_event(state, channel_id, "music.state", json!({ "repeat": mode }));
    }

    /// Enqueues a track from a chat command: starts immediately when nothing
    /// is current, otherwise appends to the queue. Caller-facing validation of
    /// argument syntax happens in the command layer; this method applies the
    /// server URL policy, duplicate/queue limits, permissions and session
    /// creation atomically under `action_lock`.
    pub fn command_enqueue(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
        request: CommandTrackRequest,
    ) -> Result<EnqueueOutcome, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        if request.url.len() > MAX_URL_ACTION_LEN {
            return Err(MusicActionError::new(
                "invalid",
                "url_too_long",
                "the URL is too long",
            ));
        }
        let url = validate_music_url(&request.url, &self.options)
            .map_err(|e| MusicActionError::new("invalid", e.code, e.message))?;
        let mut track = TrackEntry::new(url, user.brief());
        track.apply_request(request);
        if let Some(session) = self.session(channel_id) {
            let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            let duplicate = inner
                .current
                .as_ref()
                .map(|t| t.url == track.url)
                .unwrap_or(false)
                || inner.queue.iter().any(|t| t.url == track.url);
            if duplicate {
                return Err(MusicActionError::new(
                    "invalid",
                    "duplicate_track",
                    "this track is already playing or in the queue",
                ));
            }
            if inner.current.is_some() && inner.queue.len() >= MAX_QUEUE_ITEMS {
                return Err(MusicActionError::new(
                    "limit",
                    "queue_full",
                    format!("the queue is full (maximum {MAX_QUEUE_ITEMS} tracks)"),
                )
                .with_limit(MAX_QUEUE_ITEMS));
            }
        }
        let (session, _created) = self.ensure_session(state, channel_id)?;
        {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.current.is_some() {
                inner.queue.push_back(track.clone());
                let position = inner.queue.len();
                inner.updated_at = now_ms();
                drop(inner);
                self.emit_event(state, channel_id, "music.queue.updated", json!({}));
                return Ok(EnqueueOutcome::Queued {
                    position,
                    track: track.brief(),
                });
            }
        }
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.launch_track_locked(state, &session, track.clone(), "music.track.started");
        Ok(EnqueueOutcome::Started(track.brief()))
    }

    pub fn command_join(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
    ) -> Result<(), MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let _ = self.ensure_session(state, channel_id)?;
        Ok(())
    }

    pub fn command_pause(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
    ) -> Result<TrackBrief, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let session = self.require_session(channel_id)?;
        let brief = {
            let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner
                .current
                .as_ref()
                .map(|t| t.brief())
                .ok_or_else(|| {
                    MusicActionError::conflict("nothing_playing", "there is nothing playing to pause")
                })?
        };
        self.action_pause(state, &session)?;
        Ok(brief)
    }

    pub fn command_resume(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
    ) -> Result<TrackBrief, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let session = self.require_session(channel_id)?;
        let brief = {
            let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner
                .current
                .as_ref()
                .map(|t| t.brief())
                .ok_or_else(|| {
                    MusicActionError::conflict("nothing_playing", "there is nothing playing to resume")
                })?
        };
        self.action_resume(state, &session)?;
        Ok(brief)
    }

    pub fn command_skip(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
    ) -> Result<Option<TrackBrief>, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let session = self.require_session(channel_id)?;
        let previous = {
            let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.current.as_ref().map(|t| t.brief())
        };
        self.action_skip(state, &session)?;
        Ok(previous)
    }

    pub fn command_stop(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
    ) -> Result<(), MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        if self.end_session_locked(state, channel_id, "stopped", true) {
            Ok(())
        } else {
            Err(MusicActionError::not_found(
                "no_session",
                "no active music session in this channel",
            ))
        }
    }

    pub fn command_leave(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
    ) -> Result<(), MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        if self.end_session_locked(state, channel_id, "left", false) {
            Ok(())
        } else {
            Err(MusicActionError::not_found(
                "no_session",
                "no active music session in this channel",
            ))
        }
    }

    pub fn command_clear(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
    ) -> Result<usize, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let session = self.require_session(channel_id)?;
        let count;
        {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            count = inner.queue.len();
            inner.queue.clear();
            inner.history.clear();
            inner.updated_at = now_ms();
        }
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.write_event(state, channel_id, "music.queue.updated", json!({}));
        Ok(count)
    }

    pub fn command_remove(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
        index: u64,
    ) -> Result<TrackBrief, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let session = self.require_session(channel_id)?;
        let removed;
        {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            let len = inner.queue.len();
            if len == 0 {
                return Err(MusicActionError::new("invalid", "queue_empty", "the queue is empty"));
            }
            let Some(idx) = usize::try_from(index).ok().filter(|i| *i >= 1 && *i <= len) else {
                return Err(MusicActionError::new(
                    "invalid",
                    "remove_index",
                    format!("queue item index must be between 1 and {len}"),
                )
                .with_limit(len));
            };
            removed = inner.queue.remove(idx - 1).unwrap().brief();
            inner.updated_at = now_ms();
        }
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.write_event(state, channel_id, "music.queue.updated", json!({}));
        Ok(removed)
    }

    pub fn command_volume(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
        volume: i64,
    ) -> Result<(), MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        if !(0..=100).contains(&volume) {
            return Err(MusicActionError::new(
                "invalid",
                "volume_range",
                "volume must be between 0 and 100",
            ));
        }
        self.set_volume_locked(state, channel_id, volume as u8);
        Ok(())
    }

    pub fn command_shuffle(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
        enabled: Option<bool>,
    ) -> Result<bool, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let session = self.require_session(channel_id)?;
        Ok(self.set_shuffle_locked(state, channel_id, &session, enabled))
    }

    pub fn command_repeat(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
        mode: Option<&str>,
    ) -> Result<&'static str, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let session = self.require_session(channel_id)?;
        let mode: &'static str = match mode {
            Some("off") => "off",
            Some("one") => "one",
            Some("all") => "all",
            _ => {
                return Err(MusicActionError::new(
                    "invalid",
                    "repeat_mode",
                    "repeat mode must be off, one or all",
                ))
            }
        };
        self.set_repeat_locked(state, channel_id, &session, mode);
        Ok(mode)
    }

    pub fn command_queue(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
    ) -> Result<Option<QueueView>, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let Some(session) = self.session(channel_id) else {
            return Ok(None);
        };
        let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
        Ok(Some(QueueView {
            status: inner.status.to_string(),
            current: inner.current.as_ref().map(|t| t.brief()),
            queue: inner.queue.iter().map(|t| t.brief()).collect(),
            volume: inner.volume,
            shuffle: inner.shuffle,
            repeat: inner.repeat.to_string(),
        }))
    }

    pub fn command_now_playing(
        &self,
        state: &Arc<AppState>,
        user: &UserRow,
        channel_id: &str,
    ) -> Result<Option<NowPlayingView>, MusicActionError> {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.require_channel(state, user, channel_id, permissions::CH_USE_MUSIC)?;
        let Some(session) = self.session(channel_id) else {
            return Ok(None);
        };
        let inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
        Ok(Some(NowPlayingView {
            status: inner.status.to_string(),
            current: inner.current.as_ref().map(|t| t.brief()),
            queue_len: inner.queue.len(),
            volume: inner.volume,
        }))
    }

    fn require_session(&self, channel_id: &str) -> Result<Arc<Session>, MusicActionError> {
        self.session(channel_id).ok_or_else(|| {
            MusicActionError::not_found("no_session", "no active music session in this channel")
        })
    }

    // ------------------------------------------------------ session create

    /// Creates an idle music session and joins the bot to `channel_id`.
    /// Caller must hold `action_lock`.
    fn ensure_session(
        &self,
        state: &Arc<AppState>,
        channel_id: &str,
    ) -> Result<(Arc<Session>, bool), MusicActionError> {
        if let Some(session) = self.session(channel_id) {
            return Ok((session, false));
        }
        if self.sessions.lock().unwrap_or_else(|e| e.into_inner()).len() >= self.options.max_sessions {
            return Err(MusicActionError::new(
                "limit",
                "too_many_sessions",
                "the maximum number of concurrent music sessions has been reached",
            ));
        }
        // Resolve voice-room constraints first (without creating anything).
        let (preempted, voice_ok) = {
            let mut voice = state.voice.lock().unwrap_or_else(|e| e.into_inner());
            let mut preempted = None;
            if let Some(existing) = voice.channel_id.clone() {
                if existing != channel_id {
                    let humans = human_member_count(&voice.members);
                    if humans > 0 {
                        Err(MusicActionError::conflict(
                            "voice_room_busy",
                            "another voice room is already active on this server",
                        ))?
                    }
                    // Only the bot is left in another room: leave it.
                    voice.members.remove(MUSIC_BOT_ID);
                    voice.channel_id = None;
                    preempted = Some(existing);
                }
            }
            if voice.channel_id.as_deref() == Some(channel_id)
                && human_member_count(&voice.members) >= state.max_users()
            {
                Err(MusicActionError::conflict("voice_room_full", "voice room is full"))?
            }
            if voice.channel_id.is_none() {
                voice.channel_id = Some(channel_id.to_string());
            }
            voice.members.insert(
                MUSIC_BOT_ID.to_string(),
                VoiceMemberState {
                    user: music_bot_user(),
                    muted: false,
                    deafened: false,
                },
            );
            (preempted, true)
        };
        let _ = voice_ok;
        if let Some(old_channel) = preempted {
            // The bot-only room in the other channel is stopped (never holds voice lock).
            self.end_session_locked(state, &old_channel, "left", false);
        }
        state.broadcast_voice();

        let weak = self
            .weak_state
            .get()
            .cloned()
            .ok_or_else(MusicActionError::internal)?;
        let bot = BotPeers::new(weak, self.listener_callback(channel_id));
        let prefs = self.prefs_for(channel_id);
        let session = Arc::new(Session {
            channel_id: channel_id.to_string(),
            bot,
            inner: Mutex::new(SessionInner {
                status: "idle",
                current: None,
                queue: VecDeque::new(),
                history: VecDeque::new(),
                volume: prefs.volume,
                shuffle: prefs.shuffle,
                repeat: prefs.repeat,
                error: None,
                updated_at: now_ms(),
                generation: 0,
            }),
            control: Mutex::new(None),
            task: Mutex::new(None),
            listeners: std::sync::atomic::AtomicUsize::new(0),
        });
        self.sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(channel_id.to_string(), session.clone());
        {
            let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
            self.write_event(
                state,
                channel_id,
                "music.bot.joined",
                json!({ "bot": music_bot_user() }),
            );
            self.write_event(state, channel_id, "music.state", json!({}));
        }
        Ok((session, true))
    }

    /// Ends and removes a session, releasing its bot, peers, task and voice
    /// membership. Emits `track.ended` (when a track was current),
    /// `music.stopped` (when `stop_event`) and `music.bot.left`.
    /// Caller must hold `action_lock`.
    fn end_session_locked(
        &self,
        state: &Arc<AppState>,
        channel_id: &str,
        reason: &'static str,
        stop_event: bool,
    ) -> bool {
        let removed = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(channel_id);
        let Some(session) = removed else {
            return false;
        };
        self.purge_channel_searches(channel_id);
        let ended_track = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.generation = inner.generation.wrapping_add(1);
            inner.current.take()
        };
        cancel_current(&session);
        session.bot.shutdown();

        {
            let mut voice = state.voice.lock().unwrap_or_else(|e| e.into_inner());
            if voice.channel_id.as_deref() == Some(channel_id) {
                voice.members.remove(MUSIC_BOT_ID);
                if voice.members.is_empty() {
                    voice.channel_id = None;
                    voice.sharer = None;
                }
            }
        }
        state.broadcast_voice();

        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(track) = ended_track {
            self.write_event(
                state,
                channel_id,
                "music.track.ended",
                json!({ "track_id": track.id, "reason": reason, "track": track.to_dto() }),
            );
        }
        if stop_event {
            self.write_event(state, channel_id, "music.stopped", json!({}));
        }
        self.write_event(
            state,
            channel_id,
            "music.bot.left",
            json!({ "bot": music_bot_user() }),
        );
        true
    }

    fn upgrade_state(&self) -> Option<Arc<AppState>> {
        self.weak_state.get().and_then(|w| w.upgrade())
    }

    /// Forwards a WebRTC signaling payload from a human peer to the session bot.
    pub fn forward_voice_signal(&self, channel_id: &str, from: &str, payload: Value) {
        if let Some(session) = self.session(channel_id) {
            session.bot.forward_signal(from, payload);
        }
    }

    /// Drops a departed human's bot peer connection (called after the voice
    /// lock is released when a user leaves the voice room).
    pub fn on_listener_left(&self, user_id: &str) {
        let sessions: Vec<Arc<Session>> = {
            let map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.values().cloned().collect()
        };
        for session in sessions {
            session.bot.remove_peer(user_id);
        }
    }

    /// Called after a human joins another voice room (voice lock released).
    pub fn on_voice_room_released(&self, channel_id: &str) {
        let Some(state) = self.upgrade_state() else {
            return;
        };
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.end_session_locked(&state, channel_id, "left", false);
    }

    /// Called when a channel is deleted: silently releases any session and
    /// per-channel state. Caller must not hold the voice lock.
    pub fn on_channel_deleted(&self, channel_id: &str) {
        let Some(state) = self.upgrade_state() else {
            return;
        };
        let state = &state;
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        let removed = self
            .sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(channel_id);
        if let Some(session) = removed {
            {
                let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                inner.generation = inner.generation.wrapping_add(1);
                inner.current = None;
            }
            cancel_current(&session);
            session.bot.shutdown();
        }
        {
            let mut voice = state.voice.lock().unwrap_or_else(|e| e.into_inner());
            if voice.channel_id.as_deref() == Some(channel_id) {
                voice.members.remove(MUSIC_BOT_ID);
                if voice.members.is_empty() {
                    voice.channel_id = None;
                    voice.sharer = None;
                }
            }
        }
        self.prefs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(channel_id);
        self.purge_channel_searches(channel_id);
        state.broadcast_voice();
    }

    /// Stops every session during server shutdown.
    pub fn shutdown_all(&self, state: &Arc<AppState>) {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        let sessions: Vec<Arc<Session>> = {
            let mut map = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, s)| s).collect()
        };
        for session in sessions {
            {
                let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                inner.generation = inner.generation.wrapping_add(1);
                inner.current = None;
            }
            cancel_current(&session);
            session.bot.shutdown();
        }
        {
            let mut voice = state.voice.lock().unwrap_or_else(|e| e.into_inner());
            voice.members.remove(MUSIC_BOT_ID);
            if voice.members.is_empty() {
                voice.channel_id = None;
                voice.sharer = None;
            }
        }
    }

    // ---------------------------------------------------------- track start

    /// Spawns the playout task for the session's current track.
    fn spawn_track(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        track: TrackEntry,
        generation: u64,
        volume: u8,
    ) {
        let control = TrackControl::new(volume);
        *session.control.lock().unwrap_or_else(|e| e.into_inner()) = Some(control.clone());
        let handle = tokio::spawn(run_track(
            state.clone(),
            session.clone(),
            track,
            generation,
            control,
        ));
        *session.task.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
    }

    /// Makes `track` the current track and emits its start/changed event.
    /// Caller must hold `action_lock` AND `emit_lock`; any previous track must
    /// already have been cancelled and cleared.
    fn launch_track_locked(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        track: TrackEntry,
        kind: &str,
    ) -> u64 {
        let volume = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.generation = inner.generation.wrapping_add(1);
            inner.current = Some(track.clone());
            inner.status = "loading";
            inner.error = None;
            inner.updated_at = now_ms();
            inner.volume
        };
        let generation = session
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .generation;
        self.write_event(
            state,
            &session.channel_id,
            kind,
            json!({ "track_id": track.id, "track": track.to_dto() }),
        );
        self.spawn_track(state, session, track, generation, volume);
        generation
    }

    fn action_play(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        track: TrackEntry,
    ) -> Result<(), MusicActionError> {
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        let previous = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.current.take()
        };
        if let Some(prev) = previous {
            cancel_current(session);
            {
                let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                inner.status = "idle";
                inner.error = None;
                inner.updated_at = now_ms();
            }
            self.write_event(
                state,
                &session.channel_id,
                "music.track.ended",
                json!({ "track_id": prev.id, "reason": "replaced", "track": prev.to_dto() }),
            );
        } else {
            cancel_current(session);
        }
        self.launch_track_locked(state, session, track, "music.track.started");
        Ok(())
    }

    fn action_next(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        track: TrackEntry,
    ) -> Result<(), MusicActionError> {
        {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.current.is_some() {
                if inner.queue.len() >= MAX_QUEUE_ITEMS {
                    return Err(MusicActionError::new(
                        "limit",
                        "queue_full",
                        format!("the queue is full (maximum {MAX_QUEUE_ITEMS} tracks)"),
                    ));
                }
                inner.queue.push_front(track);
                inner.updated_at = now_ms();
                drop(inner);
                self.emit_event(state, &session.channel_id, "music.queue.updated", json!({}));
                return Ok(());
            }
        }
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.launch_track_locked(state, session, track, "music.track.started");
        Ok(())
    }

    fn action_queue_add(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        track: TrackEntry,
    ) -> Result<(), MusicActionError> {
        {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.current.is_some() {
                if inner.queue.len() >= MAX_QUEUE_ITEMS {
                    return Err(MusicActionError::new(
                        "limit",
                        "queue_full",
                        format!("the queue is full (maximum {MAX_QUEUE_ITEMS} tracks)"),
                    ));
                }
                inner.queue.push_back(track);
                inner.updated_at = now_ms();
                drop(inner);
                self.emit_event(state, &session.channel_id, "music.queue.updated", json!({}));
                return Ok(());
            }
        }
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.launch_track_locked(state, session, track, "music.track.started");
        Ok(())
    }

    // --------------------------------------------------------- transport ops

    fn action_pause(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
    ) -> Result<(), MusicActionError> {
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        let control = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            let ctrl = session.current_control();
            let Some(cur_id) = inner.current.as_ref().map(|c| c.id.clone()) else {
                return Err(MusicActionError::conflict(
                    "nothing_playing",
                    "there is nothing playing to pause",
                ));
            };
            let Some(ctrl) = ctrl else {
                return Err(MusicActionError::conflict(
                    "nothing_playing",
                    "there is nothing playing to pause",
                ));
            };
            if inner.status == "paused" {
                return Ok(());
            }
            ctrl.paused.store(true, Ordering::SeqCst);
            inner.status = "paused";
            inner.updated_at = now_ms();
            cur_id
        };
        self.write_event(
            state,
            &session.channel_id,
            "music.paused",
            json!({ "track_id": control }),
        );
        Ok(())
    }

    fn action_resume(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
    ) -> Result<(), MusicActionError> {
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        let track_id = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            let Some(ctrl) = session.current_control() else {
                return Ok(());
            };
            if !ctrl.paused.load(Ordering::SeqCst) {
                return Ok(());
            }
            ctrl.paused.store(false, Ordering::SeqCst);
            ctrl.resume.notify_one();
            let playing = ctrl.has_played.load(Ordering::SeqCst) && session.bot.listener_count() > 0;
            inner.status = if playing { "playing" } else { "buffering" };
            inner.updated_at = now_ms();
            inner.current.as_ref().map(|t| t.id.clone())
        };
        self.write_event(
            state,
            &session.channel_id,
            "music.resumed",
            json!({ "track_id": track_id }),
        );
        Ok(())
    }

    fn action_skip(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
    ) -> Result<(), MusicActionError> {
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        let previous = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.current.take()
        };
        let had_previous = previous.is_some();
        cancel_current(session);
        if let Some(prev) = previous {
            {
                let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
                inner.status = "idle";
                inner.error = None;
                inner.updated_at = now_ms();
            }
            self.write_event(
                state,
                &session.channel_id,
                "music.track.ended",
                json!({ "track_id": prev.id, "reason": "skipped", "track": prev.to_dto() }),
            );
        }
        let next = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            let next = inner.queue.pop_front();
            if next.is_none() && !had_previous && inner.status == "error" {
                inner.error = None;
                inner.status = "idle";
            }
            inner.updated_at = now_ms();
            next
        };
        match next {
            Some(track) => {
                self.launch_track_locked(state, session, track, "music.track.started");
            }
            None => {
                self.write_event(state, &session.channel_id, "music.state", json!({}));
            }
        }
        Ok(())
    }
}

// -------------------------------------------------------------- track task

impl MusicManager {
    fn emit_track_changed(&self, state: &Arc<AppState>, session: &Arc<Session>, track: &TrackEntry) {
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        self.write_event(
            state,
            &session.channel_id,
            "music.track.changed",
            json!({ "track_id": track.id, "track": track.to_dto() }),
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn on_opened(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        generation: u64,
        track_id: &str,
        is_live: bool,
        has_icy: bool,
    ) {
        let mut changed_track: Option<TrackEntry> = None;
        {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.generation != generation {
                return;
            }
            let Some(cur) = inner.current.as_mut() else {
                return;
            };
            if cur.id != track_id {
                return;
            }
            let mut changed = false;
            let new_source = if is_live || has_icy {
                "radio"
            } else if cur.source == "provider" {
                // Provider catalog tracks stay marked as catalog tracks while
                // playing; only their transport ended up being finite.
                "provider"
            } else {
                "direct"
            };
            if cur.source != new_source {
                cur.source = new_source;
                changed = true;
            }
            if new_source == "radio" && cur.license_kind == LicenseKind::Verified {
                // Catalog license metadata describes a file, not a live stream.
                cur.license_kind = LicenseKind::RadioUnverified;
                changed = true;
            }
            if cur.is_live != is_live {
                cur.is_live = is_live;
                changed = true;
            }
            if is_live && cur.title_is_hint {
                cur.title.clear();
                cur.title_is_hint = false;
                changed = true;
            }
            if changed {
                changed_track = Some(cur.clone());
            }
            let paused = session
                .current_control()
                .map(|c| c.paused.load(Ordering::SeqCst))
                .unwrap_or(false);
            let new_status = if paused { "paused" } else { "buffering" };
            if inner.status != new_status {
                inner.status = new_status;
            }
            inner.updated_at = now_ms();
        }
        let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(track) = changed_track {
            self.write_event(
                state,
                &session.channel_id,
                "music.track.changed",
                json!({ "track_id": track.id, "track": track.to_dto() }),
            );
        }
        self.write_event(state, &session.channel_id, "music.state", json!({}));
    }

    #[allow(clippy::too_many_arguments)]
    fn on_tags(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        generation: u64,
        track_id: &str,
        title: Option<String>,
        artist: Option<String>,
        artwork: Option<String>,
        duration_ms: Option<u64>,
    ) {
        let changed = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.generation != generation {
                return;
            }
            let Some(cur) = inner.current.as_mut() else {
                return;
            };
            if cur.id != track_id {
                return;
            }
            let mut changed = false;
            if let Some(t) = title
                .map(|t| clean_meta_text(&t, MAX_TITLE_CHARS))
                .filter(|t| !t.is_empty())
            {
                if cur.title != t {
                    cur.title = t;
                    cur.title_is_hint = false;
                    changed = true;
                }
            }
            if let Some(a) = artist
                .map(|a| clean_meta_text(&a, MAX_TITLE_CHARS))
                .filter(|a| !a.is_empty())
            {
                if cur.artist != a {
                    cur.artist = a;
                    changed = true;
                }
            }
            if let Some(art) = artwork.filter(|a| !a.is_empty()) {
                if cur.artwork.as_deref() != Some(art.as_str()) {
                    cur.artwork = Some(art);
                    changed = true;
                }
            }
            if let Some(d) = duration_ms.filter(|d| *d > 0) {
                if !cur.is_live && cur.duration_ms != Some(d) {
                    cur.duration_ms = Some(d);
                    changed = true;
                }
            }
            if changed {
                Some(cur.clone())
            } else {
                None
            }
        };
        if let Some(track) = changed {
            self.emit_track_changed(state, session, &track);
        }
    }

    fn on_icy(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        generation: u64,
        track_id: &str,
        title: &str,
        artist: &str,
    ) {
        let title = clean_meta_text(title, MAX_TITLE_CHARS);
        if title.is_empty() {
            return;
        }
        let artist = clean_meta_text(artist, MAX_TITLE_CHARS);
        let changed = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.generation != generation {
                return;
            }
            let mut changed = false;
            {
                let Some(cur) = inner.current.as_mut() else {
                    return;
                };
                if cur.id != track_id {
                    return;
                }
                if cur.title != title {
                    cur.title = title;
                    cur.title_is_hint = false;
                    changed = true;
                }
                if cur.artist != artist {
                    cur.artist = artist;
                    changed = true;
                }
                if !cur.is_live {
                    cur.is_live = true;
                    cur.source = "radio";
                    if cur.license_kind == LicenseKind::Verified {
                        cur.license_kind = LicenseKind::RadioUnverified;
                    }
                    changed = true;
                }
            }
            inner.updated_at = now_ms();
            if changed {
                inner.current.clone()
            } else {
                None
            }
        };
        if let Some(track) = changed {
            self.emit_track_changed(state, session, &track);
        }
    }

    fn on_track_playing(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        generation: u64,
        control: &TrackControl,
    ) {
        if control.paused.load(Ordering::SeqCst) {
            return;
        }
        let started: Option<TrackEntry> = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.generation != generation {
                return;
            }
            if inner.current.is_none() {
                return;
            }
            if inner.status != "playing" && !control.paused.load(Ordering::SeqCst) {
                inner.status = "playing";
                inner.updated_at = now_ms();
                inner.current.clone()
            } else {
                None
            }
        };
        if let Some(track) = started {
            self.emit_event(state, &session.channel_id, "music.state", json!({}));
            // Announce "Now playing" only after real encoded audio has started,
            // never from metadata or the queue alone.
            let lang = track.lang;
            let track_text = track_brief_text(lang, &track.brief());
            let text = t(lang, "now_playing", &[("track", &track_text)]);
            let target = track
                .reply_channel
                .clone()
                .unwrap_or_else(|| session.channel_id.clone());
            if !post_bot_reply(state, &target, &text) && target != session.channel_id {
                post_bot_reply(state, &session.channel_id, &text);
            }
        }
    }

    fn on_stalled(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        generation: u64,
        control: &TrackControl,
    ) {
        if control.paused.load(Ordering::SeqCst) {
            return;
        }
        let emit = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.generation != generation || inner.current.is_none() {
                return;
            }
            if inner.status == "playing" {
                inner.status = "buffering";
                inner.updated_at = now_ms();
                true
            } else {
                false
            }
        };
        if emit {
            self.emit_event(state, &session.channel_id, "music.state", json!({}));
        }
    }

    /// Handles the natural end or failure of a track: records history, applies
    /// repeat/auto-advance rules and starts the next track when appropriate.
    fn finish_track(
        &self,
        state: &Arc<AppState>,
        session: &Arc<Session>,
        generation: u64,
        track_id: &str,
        natural_error: Option<MusicSourceError>,
    ) {
        let _action = self.action_lock.lock().unwrap_or_else(|e| e.into_inner());
        let ended_track = {
            let mut inner = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.generation != generation {
                return;
            }
            let Some(cur) = inner.current.clone() else {
                return;
            };
            if cur.id != track_id {
                return;
            }
            inner.current = None;
            let repeating_one =
                inner.repeat == "one" && !cur.is_live && natural_error.is_none();
            if !repeating_one {
                inner.history.push_back(cur.clone());
                if inner.history.len() > MAX_HISTORY_ITEMS {
                    inner.history.pop_front();
                }
            }
            inner.status = "idle";
            inner.error = None;
            inner.updated_at = now_ms();
            cur
        };
        // Release the playout control (the task is finishing by itself).
        let _ = session.control.lock().unwrap_or_else(|e| e.into_inner()).take();
        let _ = session.take_task();

        let cid = session.channel_id.clone();
        let is_live = ended_track.is_live;
        let error_dto = natural_error
            .as_ref()
            .map(|e| MusicErrorDto { code: e.code.to_string(), message: e.message.clone() });
        let reason = if natural_error.is_some() { "error" } else { "ended" };

        // Decide and prepare the next track.
        let next_track: Option<TrackEntry> = {
            let mut guard = session.inner.lock().unwrap_or_else(|e| e.into_inner());
            let inner: &mut SessionInner = &mut guard;
            let mut next: Option<TrackEntry> = None;
            if !is_live {
                if inner.repeat == "one" && natural_error.is_none() {
                    let mut t = ended_track.clone();
                    t.id = format!("trk-{}", uuid::Uuid::new_v4().simple());
                    next = Some(t);
                } else if let Some(t) = inner.queue.pop_front() {
                    next = Some(t);
                } else if inner.repeat == "all" && natural_error.is_none() {
                    while let Some(h) = inner.history.pop_front() {
                        inner.queue.push_back(h);
                    }
                    next = inner.queue.pop_front();
                }
            }
            if next.is_none() {
                if let Some(err) = &error_dto {
                    inner.status = "error";
                    inner.error = Some(err.clone());
                }
                inner.updated_at = now_ms();
            }
            next
        };

        {
            let _emit = self.emit_lock.lock().unwrap_or_else(|e| e.into_inner());
            self.write_event(
                state,
                &cid,
                "music.track.ended",
                json!({ "track_id": ended_track.id, "reason": reason, "track": ended_track.to_dto() }),
            );
            if let Some(err) = &error_dto {
                self.write_event(
                    state,
                    &cid,
                    "music.error",
                    json!({ "error": err, "track_id": ended_track.id }),
                );
            }
            if let Some(track) = next_track {
                self.launch_track_locked(state, session, track, "music.track.started");
            } else {
                self.write_event(state, &cid, "music.state", json!({}));
            }
        }
        if let Some(err) = natural_error {
            let lang = ended_track.lang;
            let track_text = track_brief_text(lang, &ended_track.brief());
            let reason_text = source_error(lang, err.code);
            let text = t(
                lang,
                "track_failed",
                &[("track", &track_text), ("reason", &reason_text)],
            );
            let target = ended_track
                .reply_channel
                .clone()
                .unwrap_or_else(|| cid.clone());
            if !post_bot_reply(state, &target, &text) && target != cid {
                post_bot_reply(state, &cid, &text);
            }
        }
    }
}

struct PlayoutFlags {
    eos: bool,
    error: Option<MusicSourceError>,
    pcm_closed: bool,
    notices_closed: bool,
}

fn handle_notice(
    state: &Arc<AppState>,
    session: &Arc<Session>,
    generation: u64,
    track_id: &str,
    notice: AudioNotice,
    flags: &mut PlayoutFlags,
) {
    match notice {
        AudioNotice::Tags {
            title,
            artist,
            artwork,
            duration_ms,
        } => {
            state.music.on_tags(
                state,
                session,
                generation,
                track_id,
                title,
                artist,
                artwork,
                duration_ms,
            );
        }
        AudioNotice::Icy { title, artist } => {
            state
                .music
                .on_icy(state, session, generation, track_id, &title, &artist);
        }
        AudioNotice::Eos => flags.eos = true,
        AudioNotice::Error(e) => flags.error = Some(e),
    }
}

async fn run_track(
    state: Arc<AppState>,
    session: Arc<Session>,
    track: TrackEntry,
    generation: u64,
    control: Arc<TrackControl>,
) {
    let music = state.music.clone();
    let track_id = track.id.clone();
    let cancel = control.cancel.clone();

    // 1. Open the remote source (DNS/SSRF/redirect validation happens here).
    let client = match &music.client {
        Ok(c) => c.clone(),
        Err(e) => {
            music.finish_track(&state, &session, generation, &track_id, Some(e.clone()));
            return;
        }
    };
    let opened = tokio::select! {
        _ = cancel.cancelled() => return,
        _ = state.cancel.cancelled() => return,
        res = open_music_stream(&client, track.url.clone()) => res,
    };
    let opened = match opened {
        Ok(o) => o,
        Err(e) => {
            if cancel.is_cancelled() || state.cancel.is_cancelled() {
                return;
            }
            music.finish_track(&state, &session, generation, &track_id, Some(e));
            return;
        }
    };
    if cancel.is_cancelled() || state.cancel.is_cancelled() {
        return;
    }
    let OpenedStream {
        response,
        is_live,
        content_length,
        icy_metaint,
        mime,
        has_icy,
    } = opened;
    music.on_opened(&state, &session, generation, &track_id, is_live, has_icy);
    if cancel.is_cancelled() {
        return;
    }

    // 2. Start the streaming reader + decoder pipeline and the Opus encoder.
    let (notice_tx, mut notice_rx) = mpsc::channel::<AudioNotice>(NOTICE_CHANNEL_CAPACITY);
    let (pcm_tx, mut pcm_rx) = mpsc::channel::<Vec<f32>>(PCM_QUEUE_BLOCKS);
    let finite_limit = if is_live { None } else { content_length };
    let _tasks = spawn_audio_pipeline(
        response,
        icy_metaint,
        finite_limit,
        mime,
        notice_tx,
        pcm_tx,
        cancel.clone(),
    );

    let mut encoder = match opus_rs::OpusEncoder::new(
        SAMPLE_RATE as i32,
        2,
        opus_rs::Application::Audio,
    ) {
        Ok(mut enc) => {
            enc.set_signal(opus_rs::Signal::Music);
            enc.bitrate_bps = 96_000;
            enc.complexity = 5;
            enc
        }
        Err(e) => {
            music.finish_track(
                &state,
                &session,
                generation,
                &track_id,
                Some(MusicSourceError::new(
                    "internal",
                    format!("could not initialize the audio encoder: {e}"),
                )),
            );
            return;
        }
    };
    let mut scaled = vec![0f32; FRAMES_PER_BLOCK * 2];
    let mut out = vec![0u8; 4000];
    let track_local = session.bot.track();

    // 3. Playout loop.
    let mut flags = PlayoutFlags {
        eos: false,
        error: None,
        pcm_closed: false,
        notices_closed: false,
    };
    let mut block: Option<Vec<f32>> = None;
    let mut next_tick: Option<Instant> = None;
    let mut position_ms: u64 = 0;

    'playout: loop {
        if cancel.is_cancelled() || state.cancel.is_cancelled() {
            return;
        }
        // Drain pending notices (metadata / lifecycle) without blocking.
        while !flags.notices_closed {
            match notice_rx.try_recv() {
                Ok(n) => handle_notice(&state, &session, generation, &track_id, n, &mut flags),
                Err(mpsc::error::TryRecvError::Empty) => break,
                Err(mpsc::error::TryRecvError::Disconnected) => flags.notices_closed = true,
            }
        }
        if flags.error.is_some() {
            break;
        }
        if flags.eos && block.is_none() && flags.pcm_closed {
            break;
        }
        if block.is_none() && !flags.pcm_closed {
            match pcm_rx.try_recv() {
                Ok(b) => block = Some(b),
                Err(mpsc::error::TryRecvError::Empty) => {}
                Err(mpsc::error::TryRecvError::Disconnected) => {
                    flags.pcm_closed = true;
                    // The decoder sends its final notice before dropping the
                    // PCM sender; drain anything already queued.
                    while !flags.notices_closed {
                        match notice_rx.try_recv() {
                            Ok(n) => {
                                handle_notice(&state, &session, generation, &track_id, n, &mut flags)
                            }
                            Err(mpsc::error::TryRecvError::Empty) => break,
                            Err(mpsc::error::TryRecvError::Disconnected) => {
                                flags.notices_closed = true
                            }
                        }
                    }
                    if flags.error.is_none() && !flags.eos {
                        flags.eos = true;
                    }
                }
            }
        }
        if flags.error.is_some() {
            break;
        }
        if flags.eos && block.is_none() && flags.pcm_closed {
            break;
        }

        if block.is_none() {
            // Buffer underrun / startup: wait for audio, metadata or control.
            next_tick = None;
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = state.cancel.cancelled() => return,
                n = notice_rx.recv(), if !flags.notices_closed => {
                    match n {
                        Some(n) => handle_notice(&state, &session, generation, &track_id, n, &mut flags),
                        None => flags.notices_closed = true,
                    }
                }
                b = pcm_rx.recv(), if !flags.pcm_closed => {
                    match b {
                        Some(b) => block = Some(b),
                        None => flags.pcm_closed = true,
                    }
                }
                _ = control.resume.notified(), if control.paused.load(Ordering::SeqCst) => {}
                _ = session.bot.listener_changed() => {}
            }
            continue;
        }

        // Paused: hold the next block without advancing position.
        if control.paused.load(Ordering::SeqCst) {
            next_tick = None;
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = state.cancel.cancelled() => return,
                _ = control.resume.notified() => {}
                n = notice_rx.recv(), if !flags.notices_closed => {
                    match n {
                        Some(n) => handle_notice(&state, &session, generation, &track_id, n, &mut flags),
                        None => flags.notices_closed = true,
                    }
                }
            }
            continue;
        }

        // Nobody is connected (no confirmed peer yet): hold playout so a
        // listener always starts from the current position instead of joining
        // an already-advanced stream.
        if session.bot.listener_count() == 0 {
            next_tick = None;
            music.on_stalled(&state, &session, generation, &control);
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = state.cancel.cancelled() => return,
                _ = session.bot.listener_changed() => {}
                n = notice_rx.recv(), if !flags.notices_closed => {
                    match n {
                        Some(n) => handle_notice(&state, &session, generation, &track_id, n, &mut flags),
                        None => flags.notices_closed = true,
                    }
                }
            }
            continue;
        }

        // Real-time pacing (20 ms per Opus frame).
        if let Some(target) = next_tick {
            let now = Instant::now();
            if target > now {
                tokio::select! {
                    _ = cancel.cancelled() => return,
                    _ = state.cancel.cancelled() => return,
                    _ = tokio::time::sleep(target - now) => {}
                }
            }
        }
        if cancel.is_cancelled() || state.cancel.is_cancelled() {
            return;
        }
        let Some(samples) = block.take() else {
            continue;
        };
        let volume = control.volume.load(Ordering::SeqCst) as f32 / 100.0;
        let count = samples.len().min(scaled.len());
        for (i, slot) in scaled.iter_mut().enumerate() {
            *slot = if i < count { samples[i] * volume } else { 0.0 };
        }
        let encoded_len = match encoder.encode(&scaled, FRAMES_PER_BLOCK, &mut out) {
            Ok(n) if n > 0 => n,
            Ok(_) => continue,
            Err(_) => {
                music.finish_track(
                    &state,
                    &session,
                    generation,
                    &track_id,
                    Some(MusicSourceError::new(
                        "internal",
                        "could not encode the audio stream",
                    )),
                );
                return;
            }
        };
        let sample = opus_sample(out[..encoded_len].to_vec(), Duration::from_millis(20));
        if let Err(e) = track_local.write_sample(&sample).await {
            tracing::debug!("music track write_sample error: {e}");
        }
        if cancel.is_cancelled() || state.cancel.is_cancelled() {
            return;
        }
        let now = Instant::now();
        next_tick = Some(match next_tick {
            Some(prev) if prev + Duration::from_millis(80) > now => {
                prev + Duration::from_millis(20)
            }
            _ => now + Duration::from_millis(20),
        });
        position_ms = position_ms.saturating_add(20);
        control.position_ms.store(position_ms, Ordering::SeqCst);
        if !control.has_played.swap(true, Ordering::SeqCst) {
            music.on_track_playing(&state, &session, generation, &control);
        }
        continue 'playout;
    }

    // 4. Pipeline finished (EOS or error).
    drop(_tasks);
    if cancel.is_cancelled() || state.cancel.is_cancelled() {
        return;
    }
    while !flags.notices_closed {
        match notice_rx.try_recv() {
            Ok(AudioNotice::Error(e)) => flags.error = Some(e),
            Ok(_) => {}
            Err(mpsc::error::TryRecvError::Empty) => break,
            Err(mpsc::error::TryRecvError::Disconnected) => flags.notices_closed = true,
        }
    }
    music.finish_track(&state, &session, generation, &track_id, flags.error);
}

// End of file (tests live in `music_tests.rs` / integration tests).
