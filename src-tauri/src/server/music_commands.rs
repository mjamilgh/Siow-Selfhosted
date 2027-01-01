//! Chat command layer for Siow Music (`/play`, `/search`, `/radio`, ...).
//!
//! Commands arrive through the WebSocket as `music.command` (never as ordinary
//! chat messages) and are parsed here. Every reply is persisted as a real chat
//! message authored by the hidden Siow Music bot and broadcast via the normal
//! chat events. Ordinary playback controls only require channel access plus
//! `use_music`; no `manage_music` permission is required.

use std::sync::Arc;
use std::time::Duration;

use serde_json::json;

use super::models::UserRow;
use super::music::{
    post_bot_reply, track_brief_text, CommandTrackRequest, EnqueueOutcome, MusicActionError,
    NowPlayingView, QueueView, TrackBrief, MAX_QUEUE_ITEMS,
};
use super::music_i18n::{
    ellipsize, format_search_line, is_source_error_code, repeat_display, source_error,
    status_display, t, BotLang,
};
use super::music_providers::{
    candidates_to_dtos, LicenseKind, SearchCandidate, SearchKind, SearchLookupError, SearchOutcome,
};
use super::{permissions, AppState};

/// Maximum characters accepted for an entire command message (covers the
/// longest allowed URL plus the command prefix).
pub const MAX_COMMAND_CHARS: usize = 2200;
/// Maximum characters accepted for a search query or song/station name.
pub const MAX_QUERY_CHARS: usize = 200;
/// Hard cap for a single bot chat reply (DB limit is 4000 / bot cap 3900).
pub const REPLY_BUDGET_CHARS: usize = 3800;

/// Per-user and per-channel command rate limits (in addition to the
/// per-connection WebSocket bucket).
pub const CMD_RATE_WINDOW: Duration = Duration::from_secs(10);
pub const CMD_RATE_PER_USER: usize = 20;
pub const CMD_RATE_PER_CHANNEL: usize = 40;
/// Online provider searches are more expensive (outbound HTTP), so they get a
/// tighter budget.
pub const SEARCH_RATE_WINDOW: Duration = Duration::from_secs(30);
pub const SEARCH_RATE_PER_USER: usize = 8;
pub const SEARCH_RATE_PER_CHANNEL: usize = 16;

// ------------------------------------------------------------------ parsing

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlayInput {
    Query(String),
    Number(u64),
    Url(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShuffleInput {
    Toggle,
    On,
    Off,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RepeatInput {
    Off,
    One,
    All,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedCommand {
    Help,
    Play(PlayInput),
    Search(String),
    Radio(String),
    Queue,
    NowPlaying,
    Pause,
    Resume,
    Skip,
    Stop,
    Clear,
    Remove(u64),
    Volume(i64),
    Shuffle(ShuffleInput),
    Repeat(RepeatInput),
    Join,
    Leave,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandParseError {
    Empty,
    TooLong,
    InvalidChars,
    NotACommand,
    UnknownCommand { name: String },
    MissingArg { usage_key: &'static str },
    QueryTooLong { max: usize },
    UrlTooLong,
    VolumeInvalid,
    RemoveInvalid,
    BadRepeatMode,
    BadShuffleArg,
}

/// Converts Persian (`۰-۹`) and Arabic-Indic (`٠-٩`) digits to ASCII digits.
pub fn normalize_digits(input: &str) -> String {
    input
        .chars()
        .map(|c| match c {
            '\u{06F0}'..='\u{06F9}' => {
                char::from_u32(c as u32 - 0x06F0 + '0' as u32).unwrap_or(c)
            }
            '\u{0660}'..='\u{0669}' => {
                char::from_u32(c as u32 - 0x0660 + '0' as u32).unwrap_or(c)
            }
            other => other,
        })
        .collect()
}

fn parse_unsigned(input: &str) -> Option<u64> {
    let norm = normalize_digits(input.trim());
    if norm.is_empty() || !norm.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(norm.parse::<u64>().unwrap_or(u64::MAX))
}

fn parse_signed(input: &str) -> Option<i64> {
    let norm = normalize_digits(input.trim());
    let body = norm.strip_prefix('-').unwrap_or(&norm);
    if body.is_empty() || !body.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    match norm.parse::<i64>() {
        Ok(v) => Some(v),
        Err(_) => Some(if norm.starts_with('-') { i64::MIN } else { i64::MAX }),
    }
}

fn is_url_like(arg: &str) -> bool {
    let Some(idx) = arg.find("://") else {
        return false;
    };
    if idx == 0 {
        return false;
    }
    arg[..idx]
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

fn sanitize_command_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(24)
        .collect();
    if cleaned.is_empty() {
        "?".to_string()
    } else {
        cleaned.to_ascii_lowercase()
    }
}

fn parse_query_arg(arg: &str, usage_key: &'static str) -> Result<String, CommandParseError> {
    let trimmed = arg.trim();
    if trimmed.is_empty() {
        return Err(CommandParseError::MissingArg { usage_key });
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(CommandParseError::InvalidChars);
    }
    if trimmed.chars().count() > MAX_QUERY_CHARS {
        return Err(CommandParseError::QueryTooLong {
            max: MAX_QUERY_CHARS,
        });
    }
    Ok(trimmed.to_string())
}

/// Parses a chat slash command. Aliases:
/// `p`→play, `find`→search, `station`→radio, `q`→queue, `np`→nowplaying,
/// `unpause`→resume, `next`→skip, `rm`→remove, `vol`→volume, `sh`→shuffle,
/// `loop`→repeat, `h`/`commands`→help.
pub fn parse_command(text: &str) -> Result<ParsedCommand, CommandParseError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(CommandParseError::Empty);
    }
    if trimmed.chars().count() > MAX_COMMAND_CHARS {
        return Err(CommandParseError::TooLong);
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(CommandParseError::InvalidChars);
    }
    let Some(body) = trimmed.strip_prefix('/') else {
        return Err(CommandParseError::NotACommand);
    };
    let body = body.trim_start();
    if body.is_empty() {
        return Err(CommandParseError::Empty);
    }
    let mut split = body.splitn(2, char::is_whitespace);
    let raw_name = split.next().unwrap_or("");
    let arg = split.next().unwrap_or("").trim();
    let name = raw_name.to_ascii_lowercase();
    if name.is_empty() {
        return Err(CommandParseError::Empty);
    }
    match name.as_str() {
        "help" | "h" | "commands" => Ok(ParsedCommand::Help),
        "play" | "p" => {
            if arg.is_empty() {
                return Err(CommandParseError::MissingArg {
                    usage_key: "usage.play",
                });
            }
            if is_url_like(arg) {
                if arg.len() > super::music_url::MAX_URL_LEN {
                    return Err(CommandParseError::UrlTooLong);
                }
                return Ok(ParsedCommand::Play(PlayInput::Url(arg.to_string())));
            }
            if let Some(n) = parse_unsigned(arg) {
                return Ok(ParsedCommand::Play(PlayInput::Number(n)));
            }
            let query = parse_query_arg(arg, "usage.play")?;
            Ok(ParsedCommand::Play(PlayInput::Query(query)))
        }
        "search" | "find" => {
            let query = parse_query_arg(arg, "usage.search")?;
            Ok(ParsedCommand::Search(query))
        }
        "radio" | "station" => {
            let query = parse_query_arg(arg, "usage.radio")?;
            Ok(ParsedCommand::Radio(query))
        }
        "queue" | "q" => Ok(ParsedCommand::Queue),
        "nowplaying" | "np" => Ok(ParsedCommand::NowPlaying),
        "pause" => Ok(ParsedCommand::Pause),
        "resume" | "unpause" => Ok(ParsedCommand::Resume),
        "skip" | "next" => Ok(ParsedCommand::Skip),
        "stop" => Ok(ParsedCommand::Stop),
        "clear" => Ok(ParsedCommand::Clear),
        "remove" | "rm" => {
            if arg.is_empty() {
                return Err(CommandParseError::MissingArg {
                    usage_key: "usage.remove",
                });
            }
            match parse_unsigned(arg) {
                Some(n) => Ok(ParsedCommand::Remove(n)),
                None => Err(CommandParseError::RemoveInvalid),
            }
        }
        "volume" | "vol" => {
            if arg.is_empty() {
                return Err(CommandParseError::MissingArg {
                    usage_key: "usage.volume",
                });
            }
            match parse_signed(arg) {
                Some(n) if (0..=100).contains(&n) => Ok(ParsedCommand::Volume(n)),
                _ => Err(CommandParseError::VolumeInvalid),
            }
        }
        "shuffle" | "sh" => {
            if arg.is_empty() {
                return Ok(ParsedCommand::Shuffle(ShuffleInput::Toggle));
            }
            let lower = arg.to_ascii_lowercase();
            match lower.as_str() {
                "on" | "true" | "1" | "enable" => {
                    Ok(ParsedCommand::Shuffle(ShuffleInput::On))
                }
                "off" | "false" | "0" | "disable" => {
                    Ok(ParsedCommand::Shuffle(ShuffleInput::Off))
                }
                _ => Err(CommandParseError::BadShuffleArg),
            }
        }
        "repeat" | "loop" => {
            if arg.is_empty() {
                return Err(CommandParseError::MissingArg {
                    usage_key: "usage.repeat",
                });
            }
            match arg.to_ascii_lowercase().as_str() {
                "off" => Ok(ParsedCommand::Repeat(RepeatInput::Off)),
                "one" => Ok(ParsedCommand::Repeat(RepeatInput::One)),
                "all" => Ok(ParsedCommand::Repeat(RepeatInput::All)),
                _ => Err(CommandParseError::BadRepeatMode),
            }
        }
        "join" => Ok(ParsedCommand::Join),
        "leave" => Ok(ParsedCommand::Leave),
        _ => Err(CommandParseError::UnknownCommand {
            name: sanitize_command_name(raw_name),
        }),
    }
}

/// Localized text for a command parsing/validation failure.
pub fn parse_error_text(lang: BotLang, err: &CommandParseError) -> String {
    match err {
        CommandParseError::Empty | CommandParseError::NotACommand => {
            t(lang, "err.empty_command", &[])
        }
        CommandParseError::TooLong => t(lang, "err.command_too_long", &[]),
        CommandParseError::InvalidChars => t(lang, "err.query_invalid", &[]),
        CommandParseError::UnknownCommand { name } => {
            t(lang, "err.unknown_command", &[("name", name.as_str())])
        }
        CommandParseError::MissingArg { usage_key } => t(
            lang,
            "err.usage",
            &[("usage", &t(lang, usage_key, &[]))],
        ),
        CommandParseError::QueryTooLong { max } => {
            t(lang, "err.query_too_long", &[("max", &max.to_string())])
        }
        CommandParseError::UrlTooLong => t(lang, "err.url_too_long", &[]),
        CommandParseError::VolumeInvalid => t(lang, "err.volume_range", &[]),
        CommandParseError::RemoveInvalid => t(
            lang,
            "err.usage",
            &[("usage", &t(lang, "usage.remove", &[]))],
        ),
        CommandParseError::BadRepeatMode => t(lang, "err.repeat_mode", &[]),
        CommandParseError::BadShuffleArg => t(
            lang,
            "err.usage",
            &[("usage", &t(lang, "usage.shuffle", &[]))],
        ),
    }
}

/// Localized text for a music action error returned by command helpers.
pub fn action_error_text(lang: BotLang, e: &MusicActionError) -> String {
    let limit = e.limit.unwrap_or(MAX_QUEUE_ITEMS);
    match e.code.as_str() {
        "forbidden" => t(lang, "err.forbidden", &[]),
        "channel_not_found" => t(lang, "err.channel_not_found", &[]),
        "duplicate_track" => t(lang, "err.duplicate", &[]),
        "queue_full" => t(
            lang,
            "err.queue_full",
            &[("max", &limit.to_string())],
        ),
        "voice_room_busy" => t(lang, "err.voice_busy", &[]),
        "voice_room_full" => t(lang, "err.voice_full", &[]),
        "too_many_sessions" => t(lang, "err.too_many_sessions", &[]),
        "no_session" => t(lang, "err.no_session", &[]),
        "nothing_playing" => t(lang, "err.nothing_playing", &[]),
        "queue_empty" => t(lang, "err.queue_empty", &[]),
        "remove_index" => t(
            lang,
            "err.remove_index",
            &[("max", &limit.to_string())],
        ),
        "volume_range" => t(lang, "err.volume_range", &[]),
        "repeat_mode" => t(lang, "err.repeat_mode", &[]),
        "url_too_long" => t(lang, "err.url_too_long", &[]),
        "no_search" => t(lang, "err.no_search", &[]),
        "search_expired" => t(lang, "err.search_expired", &[]),
        "bad_index" => t(lang, "err.bad_index", &[("max", &limit.to_string())]),
        "rate_limited" => t(lang, "err.rate_limited", &[]),
        code if is_source_error_code(code) => source_error(lang, code),
        _ => t(lang, "err.internal", &[]),
    }
}

fn lookup_error_text(lang: BotLang, err: &SearchLookupError) -> String {
    match err {
        SearchLookupError::NoSearch => t(lang, "err.no_search", &[]),
        SearchLookupError::Expired => t(lang, "err.search_expired", &[]),
        SearchLookupError::BadIndex { max } => {
            t(lang, "err.bad_index", &[("max", &max.to_string())])
        }
    }
}

// ---------------------------------------------------------- target resolution

fn verify_origin_channel(
    state: &AppState,
    user: &UserRow,
    channel_id: &str,
    _lang: BotLang,
) -> Result<(), MusicActionError> {
    if channel_id.is_empty() {
        return Err(MusicActionError::from_code(
            "invalid",
            "channel_not_found",
            "channel not found",
        ));
    }
    let channel = state
        .db
        .channel_by_id(channel_id)
        .map_err(|_| MusicActionError::from_code("internal", "internal_error", "internal error"))?
        .ok_or_else(|| {
            MusicActionError::from_code("not_found", "channel_not_found", "channel not found")
        })?;
    let _ = channel;
    let can_view =
        permissions::channel_allowed(&state.db, user, channel_id, permissions::CH_VIEW)
            .unwrap_or(false);
    let can_use =
        permissions::channel_allowed(&state.db, user, channel_id, permissions::CH_USE_MUSIC)
            .unwrap_or(false);
    if !can_view || !can_use {
        return Err(MusicActionError::from_code(
            "forbidden",
            "forbidden",
            "you do not have permission to use music in this channel",
        ));
    }
    Ok(())
}

fn channel_usable(state: &AppState, user: &UserRow, channel_id: &str) -> bool {
    let Ok(Some(channel)) = state.db.channel_by_id(channel_id) else {
        return false;
    };
    if channel.kind != "voice" {
        return false;
    }
    permissions::channel_allowed(&state.db, user, channel_id, permissions::CH_VIEW)
        .unwrap_or(false)
        && permissions::channel_allowed(&state.db, user, channel_id, permissions::CH_USE_MUSIC)
            .unwrap_or(false)
}

/// Picks the voice channel a command should act on:
/// 1. the voice room the sender is currently connected to (if accessible),
/// 2. the origin voice channel when the command was typed in a voice room
///    view (auto-joins that room),
/// 3. an already active music session's room the sender can access.
fn resolve_target_channel(
    state: &AppState,
    user: &UserRow,
    origin_channel_id: &str,
) -> Option<String> {
    let (voice_channel, in_voice) = {
        let voice = state.voice.lock().unwrap_or_else(|e| e.into_inner());
        (voice.channel_id.clone(), voice.members.contains_key(&user.id))
    };
    if in_voice {
        if let Some(vc) = voice_channel {
            if channel_usable(state, user, &vc) {
                return Some(vc);
            }
        }
    }
    let origin_is_voice = state
        .db
        .channel_by_id(origin_channel_id)
        .ok()
        .flatten()
        .map(|c| c.kind == "voice")
        .unwrap_or(false);
    if origin_is_voice && channel_usable(state, user, origin_channel_id) {
        return Some(origin_channel_id.to_string());
    }
    let mut sessions = state.music.session_channels();
    sessions.sort();
    sessions
        .into_iter()
        .find(|cid| channel_usable(state, user, cid))
}

// -------------------------------------------------------------- formatting

fn short_track_text(lang: BotLang, brief: &TrackBrief) -> String {
    let title = if brief.title.trim().is_empty() {
        t(lang, "label.untitled", &[])
    } else {
        ellipsize(brief.title.trim(), 96)
    };
    if brief.artist.trim().is_empty() {
        title
    } else {
        format!("{title} — {}", ellipsize(brief.artist.trim(), 64))
    }
}

fn search_header(lang: BotLang, kind: SearchKind, query: &str, count: usize, minutes: u64) -> String {
    match (kind, count) {
        (SearchKind::Radio, 1) => t(lang, "radio_header_single", &[("query", query)]),
        (SearchKind::Radio, _) => t(
            lang,
            "radio_header",
            &[
                ("query", query),
                ("count", &count.to_string()),
                ("minutes", &minutes.to_string()),
            ],
        ),
        (SearchKind::Catalog, 1) => t(lang, "search_header_single", &[("query", query)]),
        (SearchKind::Catalog, _) => t(
            lang,
            "search_header",
            &[
                ("query", query),
                ("count", &count.to_string()),
                ("minutes", &minutes.to_string()),
            ],
        ),
    }
}

/// Builds a bounded, localized search/radio reply. Only the displayed prefix
/// of candidates is returned so `/play <number>` never selects an unseen item.
pub fn build_search_message(
    lang: BotLang,
    query: &str,
    candidates: &[SearchCandidate],
    minutes: u64,
    kind: SearchKind,
) -> (String, Vec<SearchCandidate>) {
    if candidates.is_empty() {
        return (String::new(), Vec::new());
    }
    let dtos = candidates_to_dtos(lang, candidates);
    let lines: Vec<String> = dtos.iter().map(|d| format_search_line(lang, d)).collect();
    let q = ellipsize(query.trim(), 80);
    for k in (1..=candidates.len()).rev() {
        let header = search_header(lang, kind, &q, k, minutes);
        let body = format!("{header}\n{}", lines[..k].join("\n"));
        if body.chars().count() <= REPLY_BUDGET_CHARS {
            return (body, candidates[..k].to_vec());
        }
    }
    let header = search_header(lang, kind, &q, 1, minutes);
    let available = REPLY_BUDGET_CHARS.saturating_sub(header.chars().count() + 1);
    let line = ellipsize(&lines[0], available.max(1));
    (
        format!("{header}\n{line}"),
        vec![candidates[0].clone()],
    )
}

fn queue_text(lang: BotLang, view: &QueueView) -> String {
    if view.current.is_none() && view.queue.is_empty() {
        return t(lang, "queue_empty", &[]);
    }
    let shuffle_label = if view.shuffle {
        t(lang, "shuffle.on", &[])
    } else {
        t(lang, "shuffle.off", &[])
    };
    let repeat_label = repeat_display(lang, &view.repeat);
    let header = t(
        lang,
        "queue_header",
        &[
            ("count", &view.queue.len().to_string()),
            ("volume", &view.volume.to_string()),
            ("shuffle", &shuffle_label),
            ("repeat", &repeat_label),
        ],
    );
    let mut out = header;
    if let Some(cur) = &view.current {
        out.push('\n');
        out.push_str(&t(
            lang,
            "queue_current",
            &[("track", &track_brief_text(lang, cur))],
        ));
    }
    let mut shown = 0usize;
    for (i, item) in view.queue.iter().enumerate() {
        let line = t(
            lang,
            "queue_item",
            &[
                ("index", &(i + 1).to_string()),
                ("track", &track_brief_text(lang, item)),
            ],
        );
        let remaining = view.queue.len() - i - 1;
        let reserve = if remaining > 0 {
            t(lang, "queue_more", &[("count", &remaining.to_string())])
                .chars()
                .count()
                + 1
        } else {
            0
        };
        if out.chars().count() + 1 + line.chars().count() + reserve > REPLY_BUDGET_CHARS {
            break;
        }
        out.push('\n');
        out.push_str(&line);
        shown += 1;
    }
    let omitted = view.queue.len() - shown;
    if omitted > 0 {
        out.push('\n');
        out.push_str(&t(
            lang,
            "queue_more",
            &[("count", &omitted.to_string())],
        ));
    }
    ellipsize(&out, REPLY_BUDGET_CHARS)
}

fn now_playing_text(lang: BotLang, view: &NowPlayingView) -> String {
    let Some(cur) = &view.current else {
        return t(lang, "now_playing_idle", &[]);
    };
    let track = track_brief_text(lang, cur);
    let status = status_display(lang, &view.status);
    let key = if view.status == "playing" {
        "now_playing_detail"
    } else {
        "now_playing_pending"
    };
    t(
        lang,
        key,
        &[
            ("track", &track),
            ("status", &status),
            ("volume", &view.volume.to_string()),
            ("queued", &view.queue_len.to_string()),
        ],
    )
}

fn request_from_candidate(
    candidate: &SearchCandidate,
    lang: BotLang,
    origin_channel_id: &str,
) -> CommandTrackRequest {
    CommandTrackRequest {
        url: candidate.url.as_str().to_string(),
        title: Some(candidate.title.clone()),
        artist: if candidate.artist.trim().is_empty() {
            None
        } else {
            Some(candidate.artist.clone())
        },
        artwork: None,
        duration_ms: candidate.duration_ms,
        provider: Some(candidate.provider_id.to_string()),
        license: candidate.license_label.clone(),
        license_url: candidate.license_url.clone(),
        license_kind: candidate.license_kind,
        source: if candidate.is_radio { "radio" } else { "provider" },
        lang,
        reply_channel: Some(origin_channel_id.to_string()),
    }
}

fn empty_results_text(
    lang: BotLang,
    query: &str,
    outcome: &SearchOutcome,
    kind: SearchKind,
) -> String {
    let q = ellipsize(query.trim(), 80);
    if outcome.providers_unavailable() {
        return match kind {
            SearchKind::Radio => t(lang, "err.radio_unavailable", &[]),
            SearchKind::Catalog => t(lang, "err.providers_unavailable", &[]),
        };
    }
    match kind {
        SearchKind::Radio => t(lang, "err.no_radio_results", &[("query", &q)]),
        SearchKind::Catalog => t(lang, "err.no_results", &[("query", &q)]),
    }
}

// -------------------------------------------------------------- dispatch

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandDispatch {
    Sync,
    Spawned,
}

/// Entry point used by the WebSocket layer for `music.command`.
pub fn handle_music_command(
    state: Arc<AppState>,
    user: UserRow,
    origin_channel_id: &str,
    lang: BotLang,
    text: &str,
) -> Result<CommandDispatch, MusicActionError> {
    verify_origin_channel(&state, &user, origin_channel_id, lang)?;
    let parsed = match parse_command(text) {
        Ok(p) => p,
        Err(e) => {
            post_bot_reply(&state, origin_channel_id, &parse_error_text(lang, &e));
            return Ok(CommandDispatch::Sync);
        }
    };
    // Outbound searches are rate limited more tightly than ordinary controls;
    // abuse is reported as a WebSocket error instead of spamming bot chat.
    let triggers_search = matches!(
        &parsed,
        ParsedCommand::Search(_) | ParsedCommand::Radio(_) | ParsedCommand::Play(PlayInput::Query(_))
    );
    if triggers_search {
        let user_key = format!("music_search:user:{}", user.id);
        let chan_key = format!("music_search:channel:{origin_channel_id}");
        let allowed_user = state
            .rate
            .check(&user_key, SEARCH_RATE_PER_USER, SEARCH_RATE_WINDOW);
        let allowed_chan = state
            .rate
            .check(&chan_key, SEARCH_RATE_PER_CHANNEL, SEARCH_RATE_WINDOW);
        if !allowed_user || !allowed_chan {
            return Err(MusicActionError::from_code(
                "limit",
                "rate_limited",
                "you are searching too quickly",
            ));
        }
    }
    Ok(dispatch_command(state, user, origin_channel_id, lang, parsed))
}

fn enqueue_reply(
    state: &Arc<AppState>,
    user: &UserRow,
    target: &str,
    lang: BotLang,
    req: CommandTrackRequest,
) -> String {
    match state.music.command_enqueue(state, user, target, req) {
        Ok(EnqueueOutcome::Started(brief)) => t(
            lang,
            "track_starting",
            &[("track", &track_brief_text(lang, &brief))],
        ),
        Ok(EnqueueOutcome::Queued { position, track }) => t(
            lang,
            "track_queued",
            &[
                ("position", &position.to_string()),
                ("track", &track_brief_text(lang, &track)),
            ],
        ),
        Err(e) => action_error_text(lang, &e),
    }
}

fn dispatch_command(
    state: Arc<AppState>,
    user: UserRow,
    origin: &str,
    lang: BotLang,
    cmd: ParsedCommand,
) -> CommandDispatch {
    let origin = origin.to_string();
    match cmd {
        ParsedCommand::Help => {
            post_bot_reply(&state, &origin, &t(lang, "help", &[]));
            CommandDispatch::Sync
        }
        ParsedCommand::Search(query) => {
            let state2 = state.clone();
            let user2 = user.clone();
            let origin2 = origin.clone();
            tokio::spawn(async move {
                let outcome = state2
                    .music
                    .run_provider_search(&query, SearchKind::Catalog)
                    .await;
                if outcome.candidates.is_empty() {
                    let text = empty_results_text(lang, &query, &outcome, SearchKind::Catalog);
                    post_bot_reply(&state2, &origin2, &text);
                    return;
                }
                let candidates = outcome.candidates;
                let ttl = state2.music.search_ttl_minutes();
                let (message, shown) =
                    build_search_message(lang, &query, &candidates, ttl, SearchKind::Catalog);
                state2
                    .music
                    .store_search_results(&user2.id, &origin2, shown);
                post_bot_reply(&state2, &origin2, &message);
            });
            CommandDispatch::Spawned
        }
        ParsedCommand::Radio(query) => {
            let target = resolve_target_channel(&state, &user, &origin);
            let state2 = state.clone();
            let user2 = user.clone();
            let origin2 = origin.clone();
            tokio::spawn(async move {
                let outcome = state2
                    .music
                    .run_provider_search(&query, SearchKind::Radio)
                    .await;
                if outcome.candidates.is_empty() {
                    let text = empty_results_text(lang, &query, &outcome, SearchKind::Radio);
                    post_bot_reply(&state2, &origin2, &text);
                    return;
                }
                let candidates = outcome.candidates;
                // A single suitable station starts immediately when the sender
                // has a voice target, mirroring `/play <query>`. Multiple
                // stations (or no voice target) are listed for `/play <number>`.
                if candidates.len() == 1 {
                    if let Some(target) = target {
                        state2
                            .music
                            .store_search_results(&user2.id, &origin2, candidates.clone());
                        let req = request_from_candidate(&candidates[0], lang, &origin2);
                        let text = enqueue_reply(&state2, &user2, &target, lang, req);
                        post_bot_reply(&state2, &origin2, &text);
                        return;
                    }
                }
                let ttl = state2.music.search_ttl_minutes();
                let (message, shown) =
                    build_search_message(lang, &query, &candidates, ttl, SearchKind::Radio);
                state2
                    .music
                    .store_search_results(&user2.id, &origin2, shown);
                post_bot_reply(&state2, &origin2, &message);
            });
            CommandDispatch::Spawned
        }
        ParsedCommand::Play(PlayInput::Query(query)) => {
            let Some(target) = resolve_target_channel(&state, &user, &origin) else {
                post_bot_reply(&state, &origin, &t(lang, "err.no_voice", &[]));
                return CommandDispatch::Sync;
            };
            let state2 = state.clone();
            let user2 = user.clone();
            let origin2 = origin.clone();
            tokio::spawn(async move {
                let outcome = state2
                    .music
                    .run_provider_search(&query, SearchKind::Catalog)
                    .await;
                if outcome.candidates.is_empty() {
                    let text = empty_results_text(lang, &query, &outcome, SearchKind::Catalog);
                    post_bot_reply(&state2, &origin2, &text);
                    return;
                }
                let candidates = outcome.candidates;
                if candidates.len() == 1 {
                    // The single-match search context still lets `/play 1`
                    // reselect the same result from the originating channel.
                    state2
                        .music
                        .store_search_results(&user2.id, &origin2, candidates.clone());
                    let req = request_from_candidate(&candidates[0], lang, &origin2);
                    let text = enqueue_reply(&state2, &user2, &target, lang, req);
                    post_bot_reply(&state2, &origin2, &text);
                    return;
                }
                let ttl = state2.music.search_ttl_minutes();
                let (message, shown) =
                    build_search_message(lang, &query, &candidates, ttl, SearchKind::Catalog);
                state2
                    .music
                    .store_search_results(&user2.id, &origin2, shown);
                post_bot_reply(&state2, &origin2, &message);
            });
            CommandDispatch::Spawned
        }
        ParsedCommand::Play(PlayInput::Number(n)) => {
            let text = match state.music.lookup_search_result(&user.id, &origin, n) {
                Ok(candidate) => match resolve_target_channel(&state, &user, &origin) {
                    None => t(lang, "err.no_voice", &[]),
                    Some(target) => {
                        let req = request_from_candidate(&candidate, lang, &origin);
                        enqueue_reply(&state, &user, &target, lang, req)
                    }
                },
                Err(e) => lookup_error_text(lang, &e),
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Play(PlayInput::Url(url)) => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => {
                    let req = CommandTrackRequest {
                        url,
                        title: None,
                        artist: None,
                        artwork: None,
                        duration_ms: None,
                        provider: Some("direct".into()),
                        license: None,
                        license_url: None,
                        license_kind: LicenseKind::DirectUnverified,
                        source: "direct",
                        lang,
                        reply_channel: Some(origin.clone()),
                    };
                    enqueue_reply(&state, &user, &target, lang, req)
                }
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Queue => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "queue_empty", &[]),
                Some(target) => match state.music.command_queue(&state, &user, &target) {
                    Ok(None) => t(lang, "queue_empty", &[]),
                    Ok(Some(view)) => queue_text(lang, &view),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::NowPlaying => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "now_playing_idle", &[]),
                Some(target) => match state
                    .music
                    .command_now_playing(&state, &user, &target)
                {
                    Ok(None) => t(lang, "now_playing_idle", &[]),
                    Ok(Some(view)) => now_playing_text(lang, &view),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Pause => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state.music.command_pause(&state, &user, &target) {
                    Ok(brief) => t(
                        lang,
                        "paused",
                        &[("title", &short_track_text(lang, &brief))],
                    ),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Resume => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state.music.command_resume(&state, &user, &target) {
                    Ok(brief) => t(
                        lang,
                        "resumed",
                        &[("title", &short_track_text(lang, &brief))],
                    ),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Skip => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state.music.command_skip(&state, &user, &target) {
                    Ok(Some(prev)) => t(
                        lang,
                        "skipped",
                        &[("title", &short_track_text(lang, &prev))],
                    ),
                    Ok(None) => t(lang, "skipped_none", &[]),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Stop => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state.music.command_stop(&state, &user, &target) {
                    Ok(()) => t(lang, "stopped", &[]),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Clear => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state.music.command_clear(&state, &user, &target) {
                    Ok(0) => t(lang, "err.queue_empty", &[]),
                    Ok(count) => t(
                        lang,
                        "queue_cleared",
                        &[("count", &count.to_string())],
                    ),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Remove(index) => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state.music.command_remove(&state, &user, &target, index) {
                    Ok(removed) => t(
                        lang,
                        "queue_removed",
                        &[("track", &track_brief_text(lang, &removed))],
                    ),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Volume(volume) => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => {
                    match state
                        .music
                        .command_volume(&state, &user, &target, volume)
                    {
                        Ok(()) => t(
                            lang,
                            "volume_set",
                            &[("volume", &volume.to_string())],
                        ),
                        Err(e) => action_error_text(lang, &e),
                    }
                }
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Shuffle(input) => {
            let enabled = match input {
                ShuffleInput::Toggle => None,
                ShuffleInput::On => Some(true),
                ShuffleInput::Off => Some(false),
            };
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state
                    .music
                    .command_shuffle(&state, &user, &target, enabled)
                {
                    Ok(true) => t(lang, "shuffle_on", &[]),
                    Ok(false) => t(lang, "shuffle_off", &[]),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Repeat(input) => {
            let mode = match input {
                RepeatInput::Off => "off",
                RepeatInput::One => "one",
                RepeatInput::All => "all",
            };
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state
                    .music
                    .command_repeat(&state, &user, &target, Some(mode))
                {
                    Ok(applied) => t(
                        lang,
                        "repeat_set",
                        &[("mode", &repeat_display(lang, applied))],
                    ),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Join => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state.music.command_join(&state, &user, &target) {
                    Ok(()) => {
                        let name = state
                            .db
                            .channel_by_id(&target)
                            .ok()
                            .flatten()
                            .map(|c| c.name)
                            .unwrap_or_else(|| t(lang, "label.voice_channel", &[]));
                        t(lang, "joined", &[("channel", &name)])
                    }
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
        ParsedCommand::Leave => {
            let text = match resolve_target_channel(&state, &user, &origin) {
                None => t(lang, "err.no_voice", &[]),
                Some(target) => match state.music.command_leave(&state, &user, &target) {
                    Ok(()) => t(lang, "left", &[]),
                    Err(e) => action_error_text(lang, &e),
                },
            };
            post_bot_reply(&state, &origin, &text);
            CommandDispatch::Sync
        }
    }
}

// -------------------------------------------------- structured WS search API

/// Handles the `music.search` WebSocket action: runs the provider search
/// asynchronously and replies to the requesting user with
/// `music.search.results` or `music.search.error`. Successful results are also
/// stored in the requester's scoped search context so `/play <number>` works.
pub fn start_music_search(
    state: Arc<AppState>,
    user: UserRow,
    origin_channel_id: &str,
    lang: BotLang,
    query: &str,
    request_id: Option<String>,
) -> Result<(), MusicActionError> {
    verify_origin_channel(&state, &user, origin_channel_id, lang)?;
    let origin = origin_channel_id.to_string();
    let query_trim = query.trim();
    let invalid: Option<(&'static str, String)> = if query_trim.is_empty() {
        Some((
            "query_required",
            t(
                lang,
                "err.usage",
                &[("usage", &t(lang, "usage.search", &[]))],
            ),
        ))
    } else if query_trim.chars().any(|c| c.is_control()) {
        Some(("query_invalid", t(lang, "err.query_invalid", &[])))
    } else if query_trim.chars().count() > MAX_QUERY_CHARS {
        Some((
            "query_too_long",
            t(
                lang,
                "err.query_too_long",
                &[("max", &MAX_QUERY_CHARS.to_string())],
            ),
        ))
    } else {
        None
    };
    if let Some((reason, message)) = invalid {
        state.send_to_user(
            &user.id,
            &json!({
                "type": "music.search.error",
                "channel_id": origin,
                "request_id": request_id,
                "reason": reason,
                "message": message,
            }),
        );
        return Ok(());
    }
    let query = query_trim.to_string();
    tokio::spawn(async move {
        let outcome = state
            .music
            .run_provider_search(&query, SearchKind::Catalog)
            .await;
        if outcome.candidates.is_empty() {
            let message = empty_results_text(lang, &query, &outcome, SearchKind::Catalog);
            let reason = if outcome.providers_unavailable() {
                "providers_unavailable"
            } else {
                "no_results"
            };
            state.send_to_user(
                &user.id,
                &json!({
                    "type": "music.search.error",
                    "channel_id": origin,
                    "request_id": request_id,
                    "query": query,
                    "reason": reason,
                    "message": message,
                }),
            );
            return;
        }
        let candidates = outcome.candidates;
        state
            .music
            .store_search_results(&user.id, &origin, candidates.clone());
        let results = candidates_to_dtos(lang, &candidates);
        state.send_to_user(
            &user.id,
            &json!({
                "type": "music.search.results",
                "channel_id": origin,
                "request_id": request_id,
                "query": query,
                "results": results,
            }),
        );
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use url::Url;

    #[test]
    fn parses_every_command_and_alias() {
        assert_eq!(parse_command("/help"), Ok(ParsedCommand::Help));
        assert_eq!(parse_command("/h"), Ok(ParsedCommand::Help));
        assert_eq!(parse_command("/commands"), Ok(ParsedCommand::Help));
        assert_eq!(
            parse_command("/play faded"),
            Ok(ParsedCommand::Play(PlayInput::Query("faded".into())))
        );
        assert_eq!(
            parse_command("  /P Faded   "),
            Ok(ParsedCommand::Play(PlayInput::Query("Faded".into())))
        );
        assert_eq!(
            parse_command("/play 3"),
            Ok(ParsedCommand::Play(PlayInput::Number(3)))
        );
        assert_eq!(
            parse_command("/play ۲"),
            Ok(ParsedCommand::Play(PlayInput::Number(2)))
        );
        assert_eq!(
            parse_command("/play https://example.org/song.opus"),
            Ok(ParsedCommand::Play(PlayInput::Url(
                "https://example.org/song.opus".into()
            )))
        );
        assert_eq!(
            parse_command("/search lofi jazz"),
            Ok(ParsedCommand::Search("lofi jazz".into()))
        );
        assert_eq!(
            parse_command("/find lofi"),
            Ok(ParsedCommand::Search("lofi".into()))
        );
        assert_eq!(
            parse_command("/radio jazz fm"),
            Ok(ParsedCommand::Radio("jazz fm".into()))
        );
        assert_eq!(
            parse_command("/station jazz"),
            Ok(ParsedCommand::Radio("jazz".into()))
        );
        assert_eq!(parse_command("/queue"), Ok(ParsedCommand::Queue));
        assert_eq!(parse_command("/q"), Ok(ParsedCommand::Queue));
        assert_eq!(parse_command("/nowplaying"), Ok(ParsedCommand::NowPlaying));
        assert_eq!(parse_command("/np"), Ok(ParsedCommand::NowPlaying));
        assert_eq!(parse_command("/pause"), Ok(ParsedCommand::Pause));
        assert_eq!(parse_command("/resume"), Ok(ParsedCommand::Resume));
        assert_eq!(parse_command("/unpause"), Ok(ParsedCommand::Resume));
        assert_eq!(parse_command("/skip"), Ok(ParsedCommand::Skip));
        assert_eq!(parse_command("/next"), Ok(ParsedCommand::Skip));
        assert_eq!(parse_command("/stop"), Ok(ParsedCommand::Stop));
        assert_eq!(parse_command("/clear"), Ok(ParsedCommand::Clear));
        assert_eq!(parse_command("/remove 4"), Ok(ParsedCommand::Remove(4)));
        assert_eq!(parse_command("/rm ۴"), Ok(ParsedCommand::Remove(4)));
        assert_eq!(parse_command("/volume 55"), Ok(ParsedCommand::Volume(55)));
        assert_eq!(parse_command("/vol ۰"), Ok(ParsedCommand::Volume(0)));
        assert_eq!(
            parse_command("/vol ۱۰۰"),
            Ok(ParsedCommand::Volume(100))
        );
        assert_eq!(
            parse_command("/shuffle"),
            Ok(ParsedCommand::Shuffle(ShuffleInput::Toggle))
        );
        assert_eq!(
            parse_command("/shuffle on"),
            Ok(ParsedCommand::Shuffle(ShuffleInput::On))
        );
        assert_eq!(
            parse_command("/sh off"),
            Ok(ParsedCommand::Shuffle(ShuffleInput::Off))
        );
        assert_eq!(
            parse_command("/repeat off"),
            Ok(ParsedCommand::Repeat(RepeatInput::Off))
        );
        assert_eq!(
            parse_command("/loop one"),
            Ok(ParsedCommand::Repeat(RepeatInput::One))
        );
        assert_eq!(
            parse_command("/repeat ALL"),
            Ok(ParsedCommand::Repeat(RepeatInput::All))
        );
        assert_eq!(parse_command("/join"), Ok(ParsedCommand::Join));
        assert_eq!(parse_command("/leave"), Ok(ParsedCommand::Leave));
    }

    #[test]
    fn rejects_invalid_and_missing_arguments() {
        assert_eq!(parse_command(""), Err(CommandParseError::Empty));
        assert_eq!(parse_command("/"), Err(CommandParseError::Empty));
        assert_eq!(parse_command("hello"), Err(CommandParseError::NotACommand));
        assert_eq!(
            parse_command("/dance"),
            Err(CommandParseError::UnknownCommand {
                name: "dance".into()
            })
        );
        assert_eq!(
            parse_command("/bad<script>"),
            Err(CommandParseError::UnknownCommand {
                name: "badscript".into()
            })
        );
        assert_eq!(
            parse_command("/play"),
            Err(CommandParseError::MissingArg {
                usage_key: "usage.play"
            })
        );
        assert_eq!(
            parse_command("/search"),
            Err(CommandParseError::MissingArg {
                usage_key: "usage.search"
            })
        );
        assert_eq!(
            parse_command("/radio"),
            Err(CommandParseError::MissingArg {
                usage_key: "usage.radio"
            })
        );
        assert_eq!(
            parse_command("/remove"),
            Err(CommandParseError::MissingArg {
                usage_key: "usage.remove"
            })
        );
        assert_eq!(
            parse_command("/remove abc"),
            Err(CommandParseError::RemoveInvalid)
        );
        assert_eq!(
            parse_command("/remove -2"),
            Err(CommandParseError::RemoveInvalid)
        );
        assert_eq!(
            parse_command("/volume"),
            Err(CommandParseError::MissingArg {
                usage_key: "usage.volume"
            })
        );
        assert_eq!(
            parse_command("/volume abc"),
            Err(CommandParseError::VolumeInvalid)
        );
        assert_eq!(
            parse_command("/volume 101"),
            Err(CommandParseError::VolumeInvalid)
        );
        assert_eq!(
            parse_command("/volume -1"),
            Err(CommandParseError::VolumeInvalid)
        );
        assert_eq!(
            parse_command("/repeat"),
            Err(CommandParseError::MissingArg {
                usage_key: "usage.repeat"
            })
        );
        assert_eq!(
            parse_command("/repeat sometimes"),
            Err(CommandParseError::BadRepeatMode)
        );
        assert_eq!(
            parse_command("/shuffle maybe"),
            Err(CommandParseError::BadShuffleArg)
        );
        assert_eq!(
            parse_command("/play line\nbreak"),
            Err(CommandParseError::InvalidChars)
        );
        assert_eq!(
            parse_command("/search zero\u{0007}bell"),
            Err(CommandParseError::InvalidChars)
        );
        let long_query = format!("/search {}", "a".repeat(MAX_QUERY_CHARS + 1));
        assert_eq!(
            parse_command(&long_query),
            Err(CommandParseError::QueryTooLong {
                max: MAX_QUERY_CHARS
            })
        );
        let long_url = format!("/play https://example.org/{}", "a".repeat(2100));
        assert_eq!(parse_command(&long_url), Err(CommandParseError::UrlTooLong));
    }

    #[test]
    fn parse_errors_are_localized_in_english_and_farsi() {
        let err = CommandParseError::UnknownCommand {
            name: "dance".into(),
        };
        let en = parse_error_text(BotLang::En, &err);
        let fa = parse_error_text(BotLang::Fa, &err);
        assert!(en.contains("/dance"));
        assert!(fa.contains("/dance"));
        assert_ne!(en, fa);
        assert!(fa.chars().any(|c| ('\u{0600}'..='\u{06FF}').contains(&c)));

        let usage = CommandParseError::MissingArg {
            usage_key: "usage.volume",
        };
        assert!(parse_error_text(BotLang::En, &usage).contains("/volume <0-100>"));
        assert!(parse_error_text(BotLang::Fa, &usage).contains("/volume"));
    }

    #[test]
    fn action_errors_map_to_localized_messages() {
        let dup = MusicActionError::from_code("invalid", "duplicate_track", "dup");
        assert_eq!(
            action_error_text(BotLang::En, &dup),
            "That track is already playing or in the queue."
        );
        assert_ne!(
            action_error_text(BotLang::En, &dup),
            action_error_text(BotLang::Fa, &dup)
        );
        let mut full = MusicActionError::from_code("limit", "queue_full", "full");
        full.limit = Some(50);
        assert!(action_error_text(BotLang::En, &full).contains("50"));
        let blocked = MusicActionError::from_code("invalid", "blocked_host", "blocked");
        assert!(action_error_text(BotLang::En, &blocked).contains("not allowed"));
        let unknown = MusicActionError::from_code("internal", "something_else", "x");
        assert_eq!(
            action_error_text(BotLang::En, &unknown),
            t(BotLang::En, "err.internal", &[])
        );
    }

    fn candidate(index: usize, provider: &'static str) -> SearchCandidate {
        SearchCandidate {
            url: Url::parse(&format!("https://example.org/track-{index}.ogg")).unwrap(),
            title: format!("Track {index}"),
            artist: "Artist".into(),
            duration_ms: Some(120_000),
            provider_id: provider,
            provider_label: "Internet Archive",
            license_label: Some("CC BY 4.0".into()),
            license_url: Some("https://creativecommons.org/licenses/by/4.0/".into()),
            license_kind: LicenseKind::Verified,
            is_radio: false,
        }
    }

    #[test]
    fn search_message_lists_results_with_license_and_bounds_output() {
        let candidates: Vec<SearchCandidate> =
            (0..4).map(|i| candidate(i, "archive")).collect();
        let (msg, shown) =
            build_search_message(BotLang::En, "track", &candidates, 5, SearchKind::Catalog);
        assert_eq!(shown.len(), 4);
        assert!(msg.contains("Search results for \"track\""));
        assert!(msg.contains("1. Track 0 — Artist · 2:00"));
        assert!(msg.contains("Provider: Internet Archive"));
        assert!(msg.contains("License: CC BY 4.0 (verified)"));
        assert!(msg.contains("Playable: yes"));
        assert!(msg.len() < REPLY_BUDGET_CHARS);

        // Huge titles/URLs must stay inside the reply budget and only keep the
        // displayed candidates selectable.
        let mut big: Vec<SearchCandidate> = (0..12).map(|i| candidate(i, "archive")).collect();
        for (i, c) in big.iter_mut().enumerate() {
            c.title = format!("{}{i}", "T".repeat(160));
            c.artist = "A".repeat(160);
            c.license_url = Some(format!("https://creativecommons.org/licenses/by/4.0/?x={}", "y".repeat(400)));
        }
        let (long_msg, shown) =
            build_search_message(BotLang::En, &"q".repeat(200), &big, 5, SearchKind::Catalog);
        assert!(long_msg.chars().count() <= REPLY_BUDGET_CHARS);
        assert!(!shown.is_empty());
        assert!(shown.len() <= big.len());
        assert!(long_msg.contains(&format!("{}. ", shown.len())));
        assert!(!long_msg.contains(&format!("{}. ", shown.len() + 1)));
    }

    #[test]
    fn radio_single_header_mentions_play_one() {
        let mut c = candidate(1, "radio");
        c.provider_label = "Radio Browser";
        c.license_label = None;
        c.license_url = None;
        c.license_kind = LicenseKind::RadioUnverified;
        c.is_radio = true;
        c.duration_ms = None;
        c.artist = "jazz".into();
        let (msg, shown) =
            build_search_message(BotLang::En, "jazz fm", &[c], 5, SearchKind::Radio);
        assert_eq!(shown.len(), 1);
        assert!(msg.contains("Found one radio station"));
        assert!(msg.contains("/play 1"));
        assert!(msg.contains("not verified by Siow"));
        assert!(msg.contains("Playable: yes"));
    }

    #[test]
    fn queue_text_truncates_very_long_queues_with_note() {
        let item = TrackBrief {
            title: "T".repeat(160),
            artist: "A".repeat(160),
            duration_ms: Some(90_000),
            provider: Some("archive".into()),
            license: Some("CC BY-SA 4.0".into()),
            license_url: Some("https://creativecommons.org/licenses/by-sa/4.0/".into()),
            license_kind: LicenseKind::Verified,
            is_radio: false,
        };
        let view = QueueView {
            status: "playing".into(),
            current: Some(item.clone()),
            queue: vec![item; MAX_QUEUE_ITEMS],
            volume: 80,
            shuffle: true,
            repeat: "all".into(),
        };
        let msg = queue_text(BotLang::En, &view);
        assert!(msg.chars().count() <= REPLY_BUDGET_CHARS);
        assert!(msg.contains("more queued track(s)"));
        assert!(msg.contains("Queue (50 waiting)"));
    }
}
