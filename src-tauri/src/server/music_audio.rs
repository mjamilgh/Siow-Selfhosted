//! Streaming audio receive, ICY metadata demultiplexing, decoding and resampling.
//!
//! Data flow (all stages are streaming and memory-bounded):
//!
//! ```text
//! reqwest response -> async reader task (ICY de-metadata, size cap)
//!     -> bounded byte channel (16 chunks) -> blocking decoder task
//!     -> 48 kHz stereo f32 blocks (960 frames / 20 ms) -> bounded PCM channel (50 blocks)
//!     -> playout / Opus encoder (driven by `music.rs`)
//! ```
//!
//! Decoding uses Symphonia for MP3, AAC (ADTS / MP4), Ogg Vorbis, FLAC and WAV,
//! and a dedicated Ogg Opus path built on `ogg` + `opus-rs` (Symphonia 0.6 does
//! not demodulate Opus). No full file is ever held in memory.

use std::io::{self, ErrorKind, Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex};

use tokio::sync::mpsc;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::music_url::MusicSourceError;

pub const SAMPLE_RATE: u32 = 48_000;
/// 20 ms at 48 kHz.
pub const FRAMES_PER_BLOCK: usize = 960;
pub const SAMPLES_PER_BLOCK: usize = FRAMES_PER_BLOCK * 2;
/// Bounded queue between the decoder and the playout loop (~1 second of audio).
pub const PCM_QUEUE_BLOCKS: usize = 50;
/// Bounded raw byte queue between the network reader and the decoder (~128 KiB).
pub const BYTE_QUEUE_CHUNKS: usize = 16;
const READ_CHUNK: usize = 8192;
/// Embedded artwork is only forwarded when reasonably small.
pub const MAX_ARTWORK_BYTES: usize = 256 * 1024;
const MAX_TITLE_CHARS: usize = 160;
const MAX_ARTIST_CHARS: usize = 160;

fn src_err(code: &'static str, message: &str) -> MusicSourceError {
    MusicSourceError::new(code, message)
}

/// Metadata and lifecycle notices emitted by the decoder task to the playout
/// supervisor. PCM blocks arrive on a separate channel.
#[derive(Debug, Clone)]
pub enum AudioNotice {
    /// Tags found in the container / embedded metadata.
    Tags {
        title: Option<String>,
        artist: Option<String>,
        artwork: Option<String>,
        duration_ms: Option<u64>,
    },
    /// Updated stream title from ICY metadata (replaces title & artist).
    Icy { title: String, artist: String },
    /// The stream ended cleanly.
    Eos,
    /// The stream failed (network interruption, malformed audio, ...).
    Error(MusicSourceError),
}

enum ByteMsg {
    Data(Vec<u8>),
    Error(MusicSourceError),
}

/// Owns the async network reader task. Dropping it cancels the reader; the
/// blocking decoder exits as soon as the byte channel closes.
pub struct AudioTasks {
    pub reader: JoinHandle<()>,
    pub decoder: JoinHandle<()>,
    cancel: CancellationToken,
}

impl Drop for AudioTasks {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.reader.abort();
    }
}

/// Spawns the network reader and the blocking decode thread.
///
/// `notice_tx` and `pcm_tx` are owned by the pipeline tasks; the caller keeps
/// the receivers. Dropping the receivers (or cancelling the token) stops the
/// pipeline.
pub fn spawn_audio_pipeline(
    response: reqwest::Response,
    metaint: Option<usize>,
    finite_limit: Option<u64>,
    mime: String,
    notice_tx: mpsc::Sender<AudioNotice>,
    pcm_tx: mpsc::Sender<Vec<f32>>,
    cancel: CancellationToken,
) -> AudioTasks {
    let (byte_tx, byte_rx) = mpsc::channel::<ByteMsg>(BYTE_QUEUE_CHUNKS);
    // Pipeline tasks use a child token so dropping `AudioTasks` stops only the
    // pipeline and never cancels the playout loop's own cancellation token.
    let pipeline_cancel = cancel.child_token();
    let reader_cancel = pipeline_cancel.clone();
    let reader_notice = notice_tx.clone();
    let reader = tokio::spawn(async move {
        read_task(response, metaint, finite_limit, byte_tx, reader_notice, reader_cancel).await;
    });
    let decoder_cancel = pipeline_cancel.clone();
    let shared_error: Arc<Mutex<Option<MusicSourceError>>> = Arc::new(Mutex::new(None));
    let channel_reader = ChannelReader::new(byte_rx, shared_error.clone());
    let meta = mime.to_ascii_lowercase();
    let decoder = tokio::task::spawn_blocking(move || {
        let result = run_decoder(
            channel_reader,
            &meta,
            &notice_tx,
            &pcm_tx,
            &decoder_cancel,
            &shared_error,
        );
        if decoder_cancel.is_cancelled() {
            return;
        }
        let notice = match result {
            Ok(()) => AudioNotice::Eos,
            Err(e) => AudioNotice::Error(e),
        };
        let _ = notice_tx.blocking_send(notice);
    });
    AudioTasks {
        reader,
        decoder,
        cancel: pipeline_cancel,
    }
}

// ---------------------------------------------------------------- net reader

fn clean_text(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if out.chars().count() >= max_chars {
            break;
        }
        if ch == '\0' {
            continue;
        }
        if ch.is_control() {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out.trim().to_string()
}

/// Parses `StreamTitle='...';` from an ICY metadata block. Returns
/// `(title, artist)`; `StreamTitle` is conventionally `Artist - Title`.
pub fn parse_icy_metadata(block: &[u8]) -> Option<(String, String)> {
    let needle = b"StreamTitle='";
    let start = block
        .windows(needle.len())
        .position(|w| w == needle)?
        + needle.len();
    let rest = &block[start..];
    let end = rest
        .windows(2)
        .position(|w| w == b"';")
        .unwrap_or(rest.len());
    let value = String::from_utf8_lossy(&rest[..end]).replace('\0', "");
    let value = clean_text(&value, MAX_TITLE_CHARS + MAX_ARTIST_CHARS + 3);
    if value.is_empty() {
        return Some((String::new(), String::new()));
    }
    if let Some((artist, title)) = value.split_once(" - ") {
        let artist = clean_text(artist, MAX_ARTIST_CHARS);
        let title = clean_text(title, MAX_TITLE_CHARS);
        if !artist.is_empty() && !title.is_empty() {
            return Some((title, artist));
        }
    }
    Some((value.clone(), String::new()))
}

async fn read_task(
    mut response: reqwest::Response,
    metaint: Option<usize>,
    finite_limit: Option<u64>,
    byte_tx: mpsc::Sender<ByteMsg>,
    notice_tx: mpsc::Sender<AudioNotice>,
    cancel: CancellationToken,
) {
    let mut total: u64 = 0;
    let mut last_icy: Option<(String, String)> = None;
    let mut out: Vec<u8> = Vec::with_capacity(READ_CHUNK);

    // ICY demultiplexing state.
    #[derive(Clone, Copy)]
    enum IcyState {
        Audio(usize),
        Len,
        Meta(usize),
    }
    let mut icy_state = metaint.map(|m| IcyState::Audio(m));
    let mut meta_buf: Vec<u8> = Vec::new();

    loop {
        let chunk = tokio::select! {
            _ = cancel.cancelled() => return,
            r = response.chunk() => r,
        };
        let bytes = match chunk {
            Ok(Some(b)) if !b.is_empty() => b,
            Ok(Some(_)) => continue,
            Ok(None) => break,
            Err(e) => {
                if cancel.is_cancelled() {
                    return;
                }
                let err = if e.is_timeout() {
                    src_err("timeout", "the audio stream timed out")
                } else {
                    src_err("network_error", "the audio stream was interrupted")
                };
                let _ = byte_tx.send(ByteMsg::Error(err)).await;
                return;
            }
        };
        total = total.saturating_add(bytes.len() as u64);
        if let Some(limit) = finite_limit {
            if total > limit {
                let _ = byte_tx
                    .send(ByteMsg::Error(src_err(
                        "source_too_large",
                        "the audio source exceeded the maximum allowed size",
                    )))
                    .await;
                return;
            }
        }
        match (metaint, icy_state.as_mut()) {
            (Some(metaint), Some(st)) => {
                let mut i = 0usize;
                while i < bytes.len() {
                    match *st {
                        IcyState::Audio(rem) => {
                            if rem == 0 {
                                *st = IcyState::Len;
                                continue;
                            }
                            let take = rem.min(bytes.len() - i);
                            out.extend_from_slice(&bytes[i..i + take]);
                            i += take;
                            *st = IcyState::Audio(rem - take);
                        }
                        IcyState::Len => {
                            let n = bytes[i] as usize * 16;
                            i += 1;
                            if n == 0 {
                                *st = IcyState::Audio(metaint);
                            } else {
                                meta_buf.clear();
                                *st = IcyState::Meta(n);
                            }
                        }
                        IcyState::Meta(rem) => {
                            let take = rem.min(bytes.len() - i);
                            meta_buf.extend_from_slice(&bytes[i..i + take]);
                            i += take;
                            if take == rem {
                                if let Some((title, artist)) = parse_icy_metadata(&meta_buf) {
                                    if !title.is_empty() || !artist.is_empty() {
                                        let pair = (title.clone(), artist.clone());
                                        if last_icy.as_ref() != Some(&pair) {
                                            last_icy = Some(pair);
                                            if notice_tx
                                                .send(AudioNotice::Icy { title, artist })
                                                .await
                                                .is_err()
                                            {
                                                return;
                                            }
                                        }
                                    }
                                }
                                *st = IcyState::Audio(metaint);
                            } else {
                                *st = IcyState::Meta(rem - take);
                            }
                        }
                    }
                    if out.len() >= READ_CHUNK {
                        if byte_tx
                            .send(ByteMsg::Data(std::mem::take(&mut out)))
                            .await
                            .is_err()
                        {
                            return;
                        }
                    }
                }
            }
            _ => {
                if !out.is_empty() {
                    if byte_tx
                        .send(ByteMsg::Data(std::mem::take(&mut out)))
                        .await
                        .is_err()
                    {
                        return;
                    }
                }
                if byte_tx.send(ByteMsg::Data(bytes.to_vec())).await.is_err() {
                    return;
                }
            }
        }
        if !out.is_empty() {
            if byte_tx
                .send(ByteMsg::Data(std::mem::take(&mut out)))
                .await
                .is_err()
            {
                return;
            }
        }
    }
}

// -------------------------------------------------------------- byte adapter

/// Blocking `Read + Seek` adapter over the async byte channel, used by both
/// Symphonia's `MediaSourceStream` and `ogg::PacketReader`.
struct ChannelReader {
    rx: mpsc::Receiver<ByteMsg>,
    buf: Vec<u8>,
    pos: usize,
    closed: bool,
    pos_total: u64,
    shared_error: Arc<Mutex<Option<MusicSourceError>>>,
}

impl ChannelReader {
    fn new(rx: mpsc::Receiver<ByteMsg>, shared_error: Arc<Mutex<Option<MusicSourceError>>>) -> Self {
        Self {
            rx,
            buf: Vec::new(),
            pos: 0,
            closed: false,
            pos_total: 0,
            shared_error,
        }
    }

    /// Pushes peeked bytes back in front of the remaining buffered data.
    fn prepend(&mut self, data: Vec<u8>) {
        if data.is_empty() {
            return;
        }
        let remaining = self.buf.split_off(self.pos);
        let mut combined = Vec::with_capacity(data.len() + remaining.len());
        combined.extend_from_slice(&data);
        combined.extend_from_slice(&remaining);
        self.buf = combined;
        self.pos = 0;
        self.pos_total = self.pos_total.saturating_sub(data.len() as u64);
    }
}

impl Read for ChannelReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        loop {
            if self.pos < self.buf.len() {
                let n = out.len().min(self.buf.len() - self.pos);
                out[..n].copy_from_slice(&self.buf[self.pos..self.pos + n]);
                self.pos += n;
                self.pos_total = self.pos_total.saturating_add(n as u64);
                return Ok(n);
            }
            if self.closed {
                return Ok(0);
            }
            match self.rx.blocking_recv() {
                Some(ByteMsg::Data(v)) => {
                    self.buf = v;
                    self.pos = 0;
                }
                Some(ByteMsg::Error(e)) => {
                    *self.shared_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(e);
                    self.closed = true;
                    return Err(io::Error::new(ErrorKind::ConnectionAborted, "audio stream error"));
                }
                None => {
                    self.closed = true;
                    return Ok(0);
                }
            }
        }
    }
}

impl Seek for ChannelReader {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        match pos {
            SeekFrom::Current(0) => Ok(self.pos_total),
            _ => Err(io::Error::new(
                ErrorKind::Unsupported,
                "the audio stream is not seekable",
            )),
        }
    }
}

impl symphonia::core::io::MediaSource for ChannelReader {
    fn is_seekable(&self) -> bool {
        false
    }
    fn byte_len(&self) -> Option<u64> {
        None
    }
}

fn source_error_from_shared(shared: &Arc<Mutex<Option<MusicSourceError>>>) -> MusicSourceError {
    shared
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_else(|| src_err("network_error", "the audio stream was interrupted"))
}

// ------------------------------------------------------------------ resampler

/// Streaming stereo resampler from an arbitrary sample rate to 48 kHz using
/// linear interpolation. Accepts mono/stereo/multichannel interleaved f32 (the
/// first two channels are used) and emits fixed 960-frame stereo blocks.
struct StereoResampler {
    src_rate: u32,
    channels: usize,
    step: f64,
    t: f64,
    prev: Option<[f32; 2]>,
    accum: Vec<f32>,
}

impl StereoResampler {
    fn new(src_rate: u32, channels: usize) -> Self {
        let rate = src_rate.max(1);
        Self {
            src_rate: rate,
            channels: channels.max(1),
            step: rate as f64 / SAMPLE_RATE as f64,
            t: 0.0,
            prev: None,
            accum: Vec::with_capacity(SAMPLES_PER_BLOCK * 2),
        }
    }

    fn emit_ready<F: FnMut(Vec<f32>) -> bool>(&mut self, emit: &mut F) -> bool {
        while self.accum.len() >= SAMPLES_PER_BLOCK {
            let block: Vec<f32> = self.accum.drain(..SAMPLES_PER_BLOCK).collect();
            if !emit(block) {
                return false;
            }
        }
        true
    }

    fn push<F: FnMut(Vec<f32>) -> bool>(&mut self, input: &[f32], emit: &mut F) -> bool {
        let ch = self.channels;
        let frames = input.len() / ch;
        if frames == 0 {
            return true;
        }
        for f in 0..frames {
            let base = f * ch;
            let l = input[base];
            let r = if ch >= 2 { input[base + 1] } else { l };
            let cur = [l, r];
            match self.prev {
                None => {
                    // Emit the very first frame directly and advance the phase.
                    self.accum.push(l);
                    self.accum.push(r);
                    self.t = self.step;
                    self.prev = Some(cur);
                    if !self.emit_ready(emit) {
                        return false;
                    }
                }
                Some(prev) => {
                    while self.t < 1.0 {
                        if self.src_rate == SAMPLE_RATE {
                            self.accum.push(prev[0]);
                            self.accum.push(prev[1]);
                        } else {
                            let t = self.t as f32;
                            let nl = prev[0] + (cur[0] - prev[0]) * t;
                            let nr = prev[1] + (cur[1] - prev[1]) * t;
                            self.accum.push(nl);
                            self.accum.push(nr);
                        }
                        self.t += self.step;
                        if self.accum.len() >= SAMPLES_PER_BLOCK * 2 {
                            if !self.emit_ready(emit) {
                                return false;
                            }
                        }
                    }
                    self.t -= 1.0;
                    self.prev = Some(cur);
                    if !self.emit_ready(emit) {
                        return false;
                    }
                }
            }
        }
        true
    }

    /// Flushes the tail and zero-pads the final partial block.
    fn finish<F: FnMut(Vec<f32>) -> bool>(&mut self, emit: &mut F) -> bool {
        if let Some(prev) = self.prev {
            while self.t < 1.0 {
                if self.src_rate == SAMPLE_RATE {
                    self.accum.push(prev[0]);
                    self.accum.push(prev[1]);
                } else {
                    // Interpolate toward the repeated last frame (equals prev).
                    self.accum.push(prev[0]);
                    self.accum.push(prev[1]);
                }
                self.t += self.step;
                if self.accum.len() >= SAMPLES_PER_BLOCK * 2 {
                    if !self.emit_ready(emit) {
                        return false;
                    }
                }
            }
        }
        if !self.accum.is_empty() {
            if self.accum.len() < SAMPLES_PER_BLOCK {
                self.accum.resize(SAMPLES_PER_BLOCK, 0.0);
            }
            if !self.emit_ready(emit) {
                return false;
            }
        }
        true
    }
}

fn send_block(
    pcm_tx: &mpsc::Sender<Vec<f32>>,
    cancel: &CancellationToken,
    block: Vec<f32>,
) -> bool {
    if cancel.is_cancelled() {
        return false;
    }
    pcm_tx.blocking_send(block).is_ok()
}

fn send_notice(notice_tx: &mpsc::Sender<AudioNotice>, notice: AudioNotice) -> bool {
    notice_tx.blocking_send(notice).is_ok()
}

// ---------------------------------------------------------------- entry point

fn run_decoder(
    mut reader: ChannelReader,
    mime: &str,
    notice_tx: &mpsc::Sender<AudioNotice>,
    pcm_tx: &mpsc::Sender<Vec<f32>>,
    cancel: &CancellationToken,
    shared_error: &Arc<Mutex<Option<MusicSourceError>>>,
) -> Result<(), MusicSourceError> {
    // Peek enough bytes to recognize Ogg Opus (first page header + OpusHead).
    let mut peeked = vec![0u8; 64];
    let mut got = 0usize;
    while got < peeked.len() {
        match reader.read(&mut peeked[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(_) => return Err(source_error_from_shared(shared_error)),
        }
    }
    peeked.truncate(got);
    if peeked.is_empty() {
        if let Some(e) = shared_error.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return Err(e);
        }
        return Err(src_err("empty_source", "the audio source is empty"));
    }
    let is_ogg = peeked.len() >= 27 && &peeked[0..4] == b"OggS";
    let opus_offset = if is_ogg {
        let segments = peeked[26] as usize;
        let start = 27 + segments;
        if start + 8 <= peeked.len() && &peeked[start..start + 8] == b"OpusHead" {
            Some(start)
        } else if peeked.len() >= 36 && &peeked[28..36] == b"OpusHead" {
            Some(28)
        } else {
            None
        }
    } else {
        None
    };
    reader.prepend(peeked);

    if opus_offset.is_some() {
        run_ogg_opus(reader, notice_tx, pcm_tx, cancel, shared_error)
    } else {
        run_symphonia(reader, mime, notice_tx, pcm_tx, cancel, shared_error)
    }
}

// ------------------------------------------------------------ Symphonia path

fn extract_symphonia_metadata(
    format: &mut Box<dyn symphonia::core::formats::FormatReader + '_>,
) -> (Option<String>, Option<String>, Option<String>) {
    let mut title: Option<String> = None;
    let mut artist: Option<String> = None;
    let mut artwork: Option<String> = None;
    let mut meta = format.metadata();
    let rev = meta.skip_to_latest();
    if let Some(rev) = rev {
        let mut containers: Vec<&symphonia::core::meta::MetadataContainer> = vec![&rev.media];
        for pt in &rev.per_track {
            containers.push(&pt.metadata);
        }
        for container in containers {
            for tag in &container.tags {
                if let Some(std) = &tag.std {
                    use symphonia::core::meta::StandardTag;
                    match std {
                        StandardTag::TrackTitle(v) if title.is_none() => {
                            let s = clean_text(v, MAX_TITLE_CHARS);
                            if !s.is_empty() {
                                title = Some(s);
                            }
                        }
                        StandardTag::Artist(v) if artist.is_none() => {
                            let s = clean_text(v, MAX_ARTIST_CHARS);
                            if !s.is_empty() {
                                artist = Some(s);
                            }
                        }
                        _ => {}
                    }
                }
                if title.is_some() && artist.is_some() {
                    continue;
                }
                let key = tag.raw.key.to_ascii_uppercase();
                let val = tag.raw.value.to_string();
                match key.as_str() {
                    "TITLE" | "\u{a9}NAM" if title.is_none() => {
                        let s = clean_text(&val, MAX_TITLE_CHARS);
                        if !s.is_empty() {
                            title = Some(s);
                        }
                    }
                    "ARTIST" | "\u{a9}ART" if artist.is_none() => {
                        let s = clean_text(&val, MAX_ARTIST_CHARS);
                        if !s.is_empty() {
                            artist = Some(s);
                        }
                    }
                    _ => {}
                }
            }
            if artwork.is_none() {
                for visual in &container.visuals {
                    if visual.data.is_empty() || visual.data.len() > MAX_ARTWORK_BYTES {
                        continue;
                    }
                    let mime = visual
                        .media_type
                        .as_deref()
                        .unwrap_or("")
                        .trim()
                        .to_ascii_lowercase();
                    let mime = if mime.starts_with("image/") && mime.len() <= 40 {
                        mime
                    } else {
                        sniff_image_mime(&visual.data).to_string()
                    };
                    if mime.starts_with("image/") {
                        artwork = Some(format!(
                            "data:{};base64,{}",
                            mime,
                            base64_encode(&visual.data)
                        ));
                        break;
                    }
                }
            }
        }
    }
    (title, artist, artwork)
}

fn map_probe_error(e: &symphonia::core::errors::Error, shared: &Arc<Mutex<Option<MusicSourceError>>>) -> MusicSourceError {
    use symphonia::core::errors::Error as E;
    match e {
        E::IoError(_) => source_error_from_shared(shared),
        E::Unsupported(_) => src_err(
            "unsupported_format",
            "the audio format is not supported",
        ),
        E::LimitError(_) => src_err("invalid_audio", "the audio source is malformed"),
        _ => src_err("invalid_audio", "the audio source is not valid audio"),
    }
}

fn run_symphonia(
    reader: ChannelReader,
    mime: &str,
    notice_tx: &mpsc::Sender<AudioNotice>,
    pcm_tx: &mpsc::Sender<Vec<f32>>,
    cancel: &CancellationToken,
    shared_error: &Arc<Mutex<Option<MusicSourceError>>>,
) -> Result<(), MusicSourceError> {
    use symphonia::core::codecs::audio::AudioDecoderOptions;
    use symphonia::core::errors::Error as SError;
    use symphonia::core::formats::probe::Hint;
    use symphonia::core::formats::{FormatOptions, TrackType};
    use symphonia::core::io::{MediaSourceStream, MediaSourceStreamOptions};
    use symphonia::core::meta::MetadataOptions;

    let mss = MediaSourceStream::new(
        Box::new(reader),
        MediaSourceStreamOptions::default(),
    );
    let mut hint = Hint::new();
    if !mime.is_empty() && mime != "application/octet-stream" {
        hint.mime_type(mime);
    }
    let mut format = symphonia::default::get_probe()
        .probe(
            &hint,
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        )
        .map_err(|e| map_probe_error(&e, shared_error))?;

    let (track_id, audio_params, duration_ms) = {
        let track = format
            .default_track(TrackType::Audio)
            .ok_or_else(|| src_err("invalid_audio", "the audio source contains no playable audio track"))?;
        let audio = track
            .codec_params
            .as_ref()
            .and_then(|p| p.audio())
            .cloned()
            .ok_or_else(|| src_err("invalid_audio", "the audio source has no audio codec parameters"))?;
        let duration_ms = match (track.time_base, track.duration) {
            (Some(tb), Some(dur)) => tb
                .calc_duration(dur)
                .map(|t| t.as_millis())
                .filter(|ms| *ms > 0)
                .map(|ms| ms as u64),
            _ => None,
        };
        (track.id, audio, duration_ms)
    };

    let (title, artist, artwork) = extract_symphonia_metadata(&mut format);
    if !send_notice(
        notice_tx,
        AudioNotice::Tags {
            title,
            artist,
            artwork,
            duration_ms,
        },
    ) {
        return Ok(());
    }
    let mut last_meta: (Option<String>, Option<String>, Option<String>) = (None, None, None);

    let mut decoder = symphonia::default::get_codecs()
        .make_audio_decoder(&audio_params, &AudioDecoderOptions::default())
        .map_err(|_| src_err("unsupported_format", "the audio codec is not supported"))?;

    let mut resampler: Option<StereoResampler> = None;
    let mut decoded: Vec<f32> = Vec::new();
    let mut bad_packets: u32 = 0;

    loop {
        if cancel.is_cancelled() {
            return Ok(());
        }
        let packet = match format.next_packet() {
            Ok(Some(p)) => p,
            Ok(None) => break,
            Err(SError::IoError(e)) if e.kind() == ErrorKind::UnexpectedEof => break,
            Err(SError::IoError(_)) => return Err(source_error_from_shared(shared_error)),
            Err(SError::ResetRequired) => continue,
            Err(SError::DecodeError(_)) => {
                bad_packets = bad_packets.saturating_add(1);
                if bad_packets > 512 {
                    return Err(src_err("invalid_audio", "the audio source is malformed"));
                }
                continue;
            }
            Err(SError::Unsupported(_)) => {
                return Err(src_err("unsupported_format", "the audio format is not supported"))
            }
            Err(_) => return Err(src_err("invalid_audio", "the audio source is malformed")),
        };
        if packet.track_id != track_id {
            continue;
        }
        // Pick up container metadata revisions (for example timed ID3 tags).
        let has_new_meta = {
            let meta = format.metadata();
            !meta.is_latest()
        };
        if has_new_meta {
            let (t, a, art) = extract_symphonia_metadata(&mut format);
            if (t.is_some() || a.is_some() || art.is_some())
                && (t.clone(), a.clone(), art.clone()) != last_meta
            {
                last_meta = (t.clone(), a.clone(), art.clone());
                if !send_notice(
                    notice_tx,
                    AudioNotice::Tags {
                        title: t,
                        artist: a,
                        artwork: art,
                        duration_ms: None,
                    },
                ) {
                    return Ok(());
                }
            }
        }
        match decoder.decode(&packet) {
            Ok(buf) => {
                bad_packets = 0;
                let spec = buf.spec();
                let rate = spec.rate();
                let channels = spec.channels().count();
                if rate == 0 || channels == 0 {
                    continue;
                }
                decoded.clear();
                buf.copy_to_vec_interleaved::<f32>(&mut decoded);
                let need_new = match &resampler {
                    Some(r) => r.src_rate != rate || r.channels != channels,
                    None => true,
                };
                if need_new {
                    if let Some(mut old) = resampler.take() {
                        let ok = old.finish(&mut |block| send_block(pcm_tx, cancel, block));
                        if !ok {
                            return Ok(());
                        }
                    }
                    resampler = Some(StereoResampler::new(rate, channels));
                }
                if let Some(r) = resampler.as_mut() {
                    if !r.push(&decoded, &mut |block| send_block(pcm_tx, cancel, block)) {
                        return Ok(());
                    }
                }
            }
            Err(SError::DecodeError(_)) => {
                bad_packets = bad_packets.saturating_add(1);
                if bad_packets > 512 {
                    return Err(src_err("invalid_audio", "the audio source is malformed"));
                }
                continue;
            }
            Err(SError::IoError(e)) if e.kind() == ErrorKind::UnexpectedEof => break,
            Err(SError::IoError(_)) => return Err(source_error_from_shared(shared_error)),
            Err(SError::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(SError::Unsupported(_)) => {
                return Err(src_err("unsupported_format", "the audio codec is not supported"))
            }
            Err(_) => return Err(src_err("decode_failed", "the audio stream could not be decoded")),
        }
    }
    if let Some(mut r) = resampler.take() {
        if !r.finish(&mut |block| send_block(pcm_tx, cancel, block)) {
            return Ok(());
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- Ogg Opus

fn parse_opus_tags(data: &[u8]) -> (Option<String>, Option<String>, Option<String>) {
    let mut title = None;
    let mut artist = None;
    let mut artwork = None;
    if data.len() < 16 || &data[0..8] != b"OpusTags" {
        return (title, artist, artwork);
    }
    let read_u32 = |at: usize| -> Option<usize> {
        data.get(at..at + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)
    };
    let mut at = 8usize;
    let vendor_len = match read_u32(at) {
        Some(v) => v,
        None => return (title, artist, artwork),
    };
    at += 4;
    if at.checked_add(vendor_len).map(|e| e > data.len()).unwrap_or(true) {
        return (title, artist, artwork);
    }
    at += vendor_len;
    let count = match read_u32(at) {
        Some(v) => v,
        None => return (title, artist, artwork),
    };
    at += 4;
    let count = count.min(1024);
    for _ in 0..count {
        let len = match read_u32(at) {
            Some(v) => v,
            None => break,
        };
        at += 4;
        if at.checked_add(len).map(|e| e > data.len()).unwrap_or(true) {
            break;
        }
        let comment = &data[at..at + len];
        at += len;
        let text = String::from_utf8_lossy(comment);
        if let Some((key, value)) = text.split_once('=') {
            let key = key.to_ascii_uppercase();
            match key.as_str() {
                "TITLE" if title.is_none() => {
                    let s = clean_text(value, MAX_TITLE_CHARS);
                    if !s.is_empty() {
                        title = Some(s);
                    }
                }
                "ARTIST" if artist.is_none() => {
                    let s = clean_text(value, MAX_ARTIST_CHARS);
                    if !s.is_empty() {
                        artist = Some(s);
                    }
                }
                "METADATA_BLOCK_PICTURE" if artwork.is_none() => {
                    if let Some(decoded) = base64_decode(value.trim()) {
                        artwork = artwork_from_flac_picture(&decoded);
                    }
                }
                _ => {}
            }
        }
    }
    (title, artist, artwork)
}

fn artwork_from_flac_picture(data: &[u8]) -> Option<String> {
    // FLAC METADATA_BLOCK_PICTURE: type(4), mime_len(4), mime, desc_len(4), desc,
    // width(4), height(4), depth(4), colors(4), data_len(4), data.
    let u32_at = |at: usize| -> Option<usize> {
        data.get(at..at + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize)
    };
    let mime_len = u32_at(4)?;
    let mime_start = 8usize;
    let mime_end = mime_start.checked_add(mime_len)?;
    if mime_end + 4 > data.len() || mime_len > 64 {
        return None;
    }
    let mime = String::from_utf8_lossy(&data[mime_start..mime_end]).to_ascii_lowercase();
    let desc_len = u32_at(mime_end)?;
    let after_desc = mime_end.checked_add(4)?.checked_add(desc_len)?;
    let data_len_at = after_desc.checked_add(16)?;
    let data_len = u32_at(data_len_at)?;
    let data_start = data_len_at.checked_add(4)?;
    let data_end = data_start.checked_add(data_len)?;
    if data_end > data.len() || data_len == 0 || data_len > MAX_ARTWORK_BYTES {
        return None;
    }
    let bytes = &data[data_start..data_end];
    let mime = if mime.starts_with("image/") && !mime.is_empty() {
        mime
    } else {
        sniff_image_mime(bytes).to_string()
    };
    if !mime.starts_with("image/") {
        return None;
    }
    Some(format!("data:{};base64,{}", mime, base64_encode(bytes)))
}

/// Returns the number of samples per channel (at 48 kHz) represented by an
/// Opus packet, derived from its TOC byte.
pub fn opus_packet_samples(data: &[u8]) -> Option<usize> {
    let toc = *data.first()?;
    let config = toc >> 3;
    let frame_samples = match config {
        0..=11 => [480usize, 960, 1920, 2880][(config % 4) as usize],
        12..=15 => [480usize, 960][(config % 2) as usize],
        16..=31 => [120usize, 240, 480, 960][(config % 4) as usize],
        _ => return None,
    };
    let code = toc & 3;
    let count = match code {
        0 => 1usize,
        1 | 2 => 2,
        3 => {
            let second = *data.get(1)?;
            (second & 0x3f) as usize
        }
        _ => 1,
    };
    if count == 0 {
        return None;
    }
    Some(frame_samples * count)
}

/// Upper bound for one logical Ogg packet assembled across continued pages.
/// Legitimate Opus audio packets are tiny and OpusTags metadata is bounded by
/// `MAX_ARTWORK_BYTES`; this prevents a malicious live stream from making
/// `ogg::PacketReader` accumulate pages without limit.
const MAX_OGG_PACKET_BYTES: u64 = 4 * 1024 * 1024;

/// Wraps `ChannelReader` for the Ogg Opus path and rejects streams that keep
/// continuing a single logical packet beyond `MAX_OGG_PACKET_BYTES`. Pages are
/// served one at a time so the guard can inspect lacing values before the Ogg
/// reader appends them to its in-memory packet buffer.
struct OggPageGuard {
    inner: ChannelReader,
    page: Vec<u8>,
    pos: usize,
    continued_bytes: u64,
}

impl OggPageGuard {
    fn new(inner: ChannelReader) -> Self {
        Self {
            inner,
            page: Vec::new(),
            pos: 0,
            continued_bytes: 0,
        }
    }

    fn fill_exact(inner: &mut ChannelReader, out: &mut [u8]) -> io::Result<usize> {
        let mut got = 0usize;
        while got < out.len() {
            match inner.read(&mut out[got..]) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(e) => return Err(e),
            }
        }
        Ok(got)
    }

    fn fetch_page(&mut self) -> io::Result<bool> {
        let mut header = [0u8; 27];
        let got = Self::fill_exact(&mut self.inner, &mut header)?;
        if got == 0 {
            return Ok(false);
        }
        if got < header.len() {
            return Err(io::Error::new(
                ErrorKind::UnexpectedEof,
                "truncated Ogg page header",
            ));
        }
        if &header[0..4] != b"OggS" {
            return Err(io::Error::new(
                ErrorKind::InvalidData,
                "missing Ogg capture pattern",
            ));
        }
        let segment_count = header[26] as usize;
        let mut segments = vec![0u8; segment_count];
        if segment_count > 0 {
            let got = Self::fill_exact(&mut self.inner, &mut segments)?;
            if got < segment_count {
                return Err(io::Error::new(
                    ErrorKind::UnexpectedEof,
                    "truncated Ogg segment table",
                ));
            }
        }
        let body_len: usize = segments.iter().map(|&s| s as usize).sum();
        let mut body = vec![0u8; body_len];
        if body_len > 0 {
            let got = Self::fill_exact(&mut self.inner, &mut body)?;
            if got < body_len {
                return Err(io::Error::new(
                    ErrorKind::UnexpectedEof,
                    "truncated Ogg page body",
                ));
            }
        }
        let ends_packet = segments.iter().any(|&s| s < 255);
        if segment_count > 0 && !ends_packet {
            self.continued_bytes = self.continued_bytes.saturating_add(body_len as u64);
            if self.continued_bytes > MAX_OGG_PACKET_BYTES {
                return Err(io::Error::new(
                    ErrorKind::InvalidData,
                    "Ogg packet exceeds the maximum allowed size",
                ));
            }
        } else {
            self.continued_bytes = 0;
        }
        self.page.clear();
        self.page.extend_from_slice(&header);
        self.page.extend_from_slice(&segments);
        self.page.extend_from_slice(&body);
        self.pos = 0;
        Ok(true)
    }
}

impl Read for OggPageGuard {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        if self.pos >= self.page.len() {
            self.page.clear();
            self.pos = 0;
            if !self.fetch_page()? {
                return Ok(0);
            }
        }
        let n = out.len().min(self.page.len() - self.pos);
        out[..n].copy_from_slice(&self.page[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

impl Seek for OggPageGuard {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        match pos {
            SeekFrom::Current(0) => Ok(self.inner.pos_total),
            _ => Err(io::Error::new(
                ErrorKind::Unsupported,
                "the audio stream is not seekable",
            )),
        }
    }
}

fn run_ogg_opus(
    reader: ChannelReader,
    notice_tx: &mpsc::Sender<AudioNotice>,
    pcm_tx: &mpsc::Sender<Vec<f32>>,
    cancel: &CancellationToken,
    shared_error: &Arc<Mutex<Option<MusicSourceError>>>,
) -> Result<(), MusicSourceError> {
    let mut packets = ogg::PacketReader::new(OggPageGuard::new(reader));
    let map_ogg = |_e: ogg::OggReadError| -> MusicSourceError {
        let mut shared = shared_error.lock().unwrap_or_else(|e| e.into_inner());
        match shared.take() {
            Some(e) => e,
            None => src_err("invalid_audio", "the Ogg Opus stream is malformed"),
        }
    };
    let head = match packets.read_packet() {
        Ok(Some(p)) => p,
        Ok(None) => return Err(src_err("invalid_audio", "the Ogg Opus stream is empty")),
        Err(e) => return Err(map_ogg(e)),
    };
    if head.data.len() < 19 || &head.data[0..8] != b"OpusHead" {
        return Err(src_err("invalid_audio", "the Ogg Opus header is invalid"));
    }
    let channels = head.data[9] as usize;
    if channels != 1 && channels != 2 {
        return Err(src_err(
            "unsupported_format",
            "only mono and stereo Opus streams are supported",
        ));
    }
    let pre_skip = u16::from_le_bytes([head.data[10], head.data[11]]) as usize;

    let mut first_audio: Option<ogg::Packet> = None;
    let mut title = None;
    let mut artist = None;
    let mut artwork = None;
    match packets.read_packet() {
        Ok(Some(p)) => {
            if p.data.len() >= 8 && &p.data[0..8] == b"OpusTags" {
                let (t, a, art) = parse_opus_tags(&p.data);
                title = t;
                artist = a;
                artwork = art;
            } else {
                first_audio = Some(p);
            }
        }
        Ok(None) => {}
        Err(e) => return Err(map_ogg(e)),
    }
    if !send_notice(
        notice_tx,
        AudioNotice::Tags {
            title,
            artist,
            artwork,
            duration_ms: None,
        },
    ) {
        return Ok(());
    }

    let mut decoder = opus_rs::OpusDecoder::new(SAMPLE_RATE as i32, channels)
        .map_err(|_| src_err("decode_failed", "could not initialize the Opus decoder"))?;
    let mut skip_remaining = pre_skip;
    let mut pcm: Vec<f32> = Vec::with_capacity(5760 * channels);
    let mut accum: Vec<f32> = Vec::with_capacity(SAMPLES_PER_BLOCK * 2);
    let mut decoded_any = false;

    loop {
        if cancel.is_cancelled() {
            return Ok(());
        }
        let pkt = if let Some(p) = first_audio.take() {
            Some(p)
        } else {
            match packets.read_packet() {
                Ok(Some(p)) => Some(p),
                Ok(None) => None,
                Err(e) => {
                    let mapped = map_ogg(e);
                    if mapped.code == "invalid_audio" && decoded_any {
                        // A truncated trailing page at EOF is treated as end of stream
                        // only if we already decoded audio; otherwise report the error.
                        None
                    } else {
                        return Err(mapped);
                    }
                }
            }
        };
        let Some(pkt) = pkt else { break };
        let data = &pkt.data[..];
        if data.len() >= 8 && &data[0..8] == b"OpusHead" {
            // Chained logical stream; stop at the boundary.
            break;
        }
        if data.is_empty() {
            continue;
        }
        let Some(frame_size) = opus_packet_samples(data) else {
            continue;
        };
        if frame_size == 0 || frame_size > 5760 {
            continue;
        }
        let needed = frame_size * channels;
        if pcm.len() < needed {
            pcm.resize(needed, 0.0);
        }
        let decoded = match decoder.decode(data, frame_size, &mut pcm[..needed]) {
            Ok(n) => n,
            Err(_) => continue,
        };
        if decoded == 0 {
            continue;
        }
        decoded_any = true;
        let mut start = 0usize;
        if skip_remaining > 0 {
            let skip = skip_remaining.min(decoded);
            skip_remaining -= skip;
            start = skip;
        }
        if start >= decoded {
            continue;
        }
        let frames = decoded - start;
        for f in 0..frames {
            let base = (start + f) * channels;
            let l = pcm[base];
            let r = if channels >= 2 { pcm[base + 1] } else { l };
            accum.push(l);
            accum.push(r);
            if accum.len() >= SAMPLES_PER_BLOCK {
                let block: Vec<f32> = accum.drain(..SAMPLES_PER_BLOCK).collect();
                if !send_block(pcm_tx, cancel, block) {
                    return Ok(());
                }
            }
        }
    }
    if !accum.is_empty() {
        accum.resize(SAMPLES_PER_BLOCK, 0.0);
        let _ = send_block(pcm_tx, cancel, accum);
    }
    Ok(())
}

// ------------------------------------------------------------------- helpers

fn sniff_image_mime(data: &[u8]) -> &'static str {
    if data.len() >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff {
        "image/jpeg"
    } else if data.len() >= 8 && &data[0..8] == b"\x89PNG\r\n\x1a\n" {
        "image/png"
    } else if data.len() >= 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        "image/webp"
    } else if data.len() >= 6 && (&data[0..6] == b"GIF87a" || &data[0..6] == b"GIF89a") {
        "image/gif"
    } else {
        "image/jpeg"
    }
}

const B64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ALPHABET[((n >> 18) & 63) as usize] as char);
        out.push(B64_ALPHABET[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(B64_ALPHABET[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(B64_ALPHABET[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let mut vals: Vec<u8> = Vec::with_capacity(text.len());
    for b in text.bytes() {
        if b == b'=' || b == b'\r' || b == b'\n' || b == b' ' || b == b'\t' {
            continue;
        }
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        vals.push(v);
    }
    if vals.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(vals.len() / 4 * 3);
    for chunk in vals.chunks(4) {
        let n = ((chunk[0] as u32) << 18)
            | ((chunk.get(1).copied().unwrap_or(0) as u32) << 12)
            | ((chunk.get(2).copied().unwrap_or(0) as u32) << 6)
            | (chunk.get(3).copied().unwrap_or(0) as u32);
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn icy_stream_title_parsing() {
        let block = b"StreamTitle='Daft Punk - One More Time';StreamUrl='https://example.com';";
        assert_eq!(
            parse_icy_metadata(block),
            Some(("One More Time".into(), "Daft Punk".into()))
        );
        let block = b"StreamTitle='Just A Title';";
        assert_eq!(
            parse_icy_metadata(block),
            Some(("Just A Title".into(), String::new()))
        );
        let block = b"StreamTitle='';";
        assert_eq!(parse_icy_metadata(block), Some((String::new(), String::new())));
        assert_eq!(parse_icy_metadata(b"garbage"), None);
        let block = b"StreamTitle='A - B - C';";
        assert_eq!(
            parse_icy_metadata(block),
            Some(("B - C".into(), "A".into()))
        );
    }

    #[test]
    fn base64_roundtrip() {
        for data in [b"".as_slice(), b"f", b"fo", b"foo", b"foobar", &[0u8, 255, 128, 1, 2, 3]] {
            let enc = base64_encode(data);
            let dec = base64_decode(&enc).unwrap();
            assert_eq!(dec, data);
        }
        assert!(base64_decode("!!!!").is_none());
    }

    #[test]
    fn opus_toc_durations() {
        // config 19 (CELT 20ms), code 0 -> 960 samples
        assert_eq!(opus_packet_samples(&[19 << 3]), Some(960));
        // config 16 (CELT 2.5ms), code 1 -> 2 frames * 120
        assert_eq!(opus_packet_samples(&[(16 << 3) | 1]), Some(240));
        // config 0 (SILK NB 10ms), code 3 with frame count 3
        assert_eq!(opus_packet_samples(&[3, 3]), Some(1440));
        // invalid count 0
        assert_eq!(opus_packet_samples(&[3, 0]), None);
    }

    fn ogg_page(flags: u8, segments: &[u8], body_len: usize) -> Vec<u8> {
        let mut page = Vec::with_capacity(27 + segments.len() + body_len);
        page.extend_from_slice(b"OggS");
        page.push(0); // stream structure version
        page.push(flags);
        page.extend_from_slice(&[0u8; 8]); // granule position
        page.extend_from_slice(&1u32.to_le_bytes()); // serial
        page.extend_from_slice(&0u32.to_le_bytes()); // sequence
        page.extend_from_slice(&0u32.to_le_bytes()); // checksum
        page.push(segments.len() as u8);
        page.extend_from_slice(segments);
        page.resize(page.len() + body_len, 0);
        page
    }

    #[test]
    fn ogg_guard_bounds_continued_packet_across_pages() {
        let (tx, rx) = mpsc::channel::<ByteMsg>(4);
        let shared = Arc::new(Mutex::new(None));
        let mut data = Vec::new();
        // First page starts a continued packet (all lacing values are 255), and
        // enough following pages exceed the packet budget without any packet end.
        let segments = vec![255u8; 255];
        let mut pages = 0;
        while (data.len() as u64) < MAX_OGG_PACKET_BYTES + 255 * 255 {
            data.extend_from_slice(&ogg_page(0x01, &segments, 255 * 255));
            pages += 1;
            assert!(pages < 200);
        }
        tx.try_send(ByteMsg::Data(data)).unwrap();
        drop(tx);
        let mut guard = OggPageGuard::new(ChannelReader::new(rx, shared));
        let mut out = [0u8; 4096];
        let mut error_kind = None;
        loop {
            match guard.read(&mut out) {
                Ok(0) => break,
                Ok(_) => continue,
                Err(e) => {
                    error_kind = Some(e.kind());
                    break;
                }
            }
        }
        assert_eq!(error_kind, Some(ErrorKind::InvalidData));
    }

    #[test]
    fn ogg_guard_accepts_packet_ending_within_budget() {
        let (tx, rx) = mpsc::channel::<ByteMsg>(4);
        let shared = Arc::new(Mutex::new(None));
        let mut data = ogg_page(0x01, &[255], 255);
        data.extend_from_slice(&ogg_page(0x01, &[10], 10));
        tx.try_send(ByteMsg::Data(data.clone())).unwrap();
        drop(tx);
        let mut guard = OggPageGuard::new(ChannelReader::new(rx, shared));
        let mut got = Vec::new();
        let mut out = [0u8; 128];
        loop {
            match guard.read(&mut out) {
                Ok(0) => break,
                Ok(n) => got.extend_from_slice(&out[..n]),
                Err(e) => panic!("unexpected error: {e}"),
            }
        }
        assert_eq!(got, data);
    }

    #[test]
    fn resampler_preserves_sample_count_and_channels() {
        // 44100 Hz mono -> 48 kHz stereo: 44100 input frames => 48000 output frames.
        let mut r = StereoResampler::new(44_100, 1);
        let input = vec![0.5f32; 44_100];
        let mut blocks: Vec<Vec<f32>> = Vec::new();
        assert!(r.push(&input, &mut |b| {
            blocks.push(b);
            true
        }));
        assert!(r.finish(&mut |b| {
            blocks.push(b);
            true
        }));
        let total_samples: usize = blocks.iter().map(|b| b.len()).sum();
        assert_eq!(total_samples % SAMPLES_PER_BLOCK, 0);
        let total_frames = total_samples / 2;
        assert!((total_frames as i64 - 48_000).abs() <= 2, "got {total_frames}");
        for b in &blocks {
            assert_eq!(b.len(), SAMPLES_PER_BLOCK);
            // Constant input must stay constant within f32 tolerance and be stereo.
            assert!((b[0] - 0.5).abs() < 0.01);
            assert!((b[1] - 0.5).abs() < 0.01);
        }
    }

    #[test]
    fn resampler_passthrough_48k() {
        let mut r = StereoResampler::new(48_000, 2);
        let mut input = Vec::new();
        for i in 0..960 {
            let v = (i as f32 / 960.0) * 0.5;
            input.push(v);
            input.push(-v);
        }
        let mut blocks = Vec::new();
        assert!(r.push(&input, &mut |b| {
            blocks.push(b);
            true
        }));
        assert!(r.finish(&mut |b| {
            blocks.push(b);
            true
        }));
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].len(), SAMPLES_PER_BLOCK);
        assert!((blocks[0][0] - 0.0).abs() < 1e-6);
        // Output lags one frame; last sample should be close to the last input.
        let last_l = blocks[0][SAMPLES_PER_BLOCK - 2];
        assert!((last_l - 0.49947917).abs() < 0.01, "last={last_l}");
    }

    #[test]
    fn resampler_downsamples_96k_to_48k() {
        let mut r = StereoResampler::new(96_000, 2);
        let mut input = Vec::with_capacity(96_000 * 2);
        for _ in 0..96_000 {
            input.push(0.25);
            input.push(0.25);
        }
        let mut frames = 0usize;
        assert!(r.push(&input, &mut |b| {
            frames += b.len() / 2;
            true
        }));
        assert!(r.finish(&mut |b| {
            frames += b.len() / 2;
            true
        }));
        assert!((frames as i64 - 48_000).abs() <= 2, "got {frames}");
    }

    #[test]
    fn flac_picture_artwork_is_extracted() {
        let mut pic = Vec::new();
        pic.extend_from_slice(&3u32.to_le_bytes()); // front cover
        let mime = b"image/png";
        pic.extend_from_slice(&(mime.len() as u32).to_le_bytes());
        pic.extend_from_slice(mime);
        pic.extend_from_slice(&0u32.to_le_bytes()); // description length
        pic.extend_from_slice(&1u32.to_le_bytes()); // width
        pic.extend_from_slice(&1u32.to_le_bytes()); // height
        pic.extend_from_slice(&24u32.to_le_bytes()); // depth
        pic.extend_from_slice(&0u32.to_le_bytes()); // colors
        let img = b"\x89PNG\r\n\x1a\nxxxx";
        pic.extend_from_slice(&(img.len() as u32).to_le_bytes());
        pic.extend_from_slice(img);
        let uri = artwork_from_flac_picture(&pic).unwrap();
        assert!(uri.starts_with("data:image/png;base64,"));
        // Oversized picture is rejected.
        let mut big = pic.clone();
        let big_len_at = big.len() - img.len() - 4;
        big[big_len_at..big_len_at + 4].copy_from_slice(&((MAX_ARTWORK_BYTES + 1) as u32).to_le_bytes());
        big.extend(std::iter::repeat(0u8).take(MAX_ARTWORK_BYTES));
        assert!(artwork_from_flac_picture(&big).is_none());
    }
}
