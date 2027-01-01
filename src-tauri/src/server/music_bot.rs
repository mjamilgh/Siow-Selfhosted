//! Server-hosted WebRTC audio participant ("Siow Music").
//!
//! Every human listener in the voice room is the deterministic WebRTC offerer
//! (their user id sorts before `siow-music-bot`). For each new offer the bot
//! pre-adds a single audio transceiver carrying a shared
//! [`TrackLocalStaticSample`] (Opus / 48 kHz / stereo) before applying the
//! remote description. webrtc-rs then *matches* that local transceiver with the
//! offer's first audio m-line (mid `0`), and the answer is generated as
//! `sendonly` on that m-line. The remaining m-lines (screen audio / video) are
//! answered `inactive`.
//!
//! All signaling for all listeners is serialized on a single task so offers,
//! candidates and renegotiations never race each other.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};

use bytes::Bytes;
use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::{MediaEngine, MIME_TYPE_OPUS};
use webrtc::api::APIBuilder;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp_transceiver::rtp_codec::RTCRtpCodecCapability;
use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
use webrtc::rtp_transceiver::RTCRtpTransceiverInit;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;
use webrtc::track::track_local::TrackLocal;

use super::models::MUSIC_BOT_ID;
use super::AppState;

pub const MUSIC_TRACK_ID: &str = "siow-music-audio";
pub const MUSIC_STREAM_ID: &str = "siow-music";
/// Maximum queued signaling commands per music session. Signals beyond this
/// are dropped instead of allowing unbounded memory growth.
const BOT_CMD_QUEUE_CAP: usize = 128;

enum BotCmd {
    Signal { from: String, payload: Value },
    RemovePeer { user_id: String },
    PeerGone { user_id: String },
    Shutdown,
}

struct PeerShared {
    connected: Mutex<HashSet<String>>,
    listeners: AtomicUsize,
    notify: Notify,
    on_change: Arc<dyn Fn(usize) + Send + Sync>,
}

impl PeerShared {
    fn emit(&self, count: usize) {
        self.listeners.store(count, Ordering::SeqCst);
        self.notify.notify_one();
        (self.on_change)(count);
    }

    fn set_connected(&self, user: &str, connected: bool) {
        let changed = {
            let mut set = self.connected.lock().unwrap_or_else(|e| e.into_inner());
            if connected {
                set.insert(user.to_string())
            } else {
                set.remove(user)
            }
        };
        if changed {
            let count = self.connected.lock().unwrap_or_else(|e| e.into_inner()).len();
            self.emit(count);
        }
    }

    fn clear(&self) {
        let count = {
            let mut set = self.connected.lock().unwrap_or_else(|e| e.into_inner());
            if set.is_empty() {
                return;
            }
            set.clear();
            0
        };
        self.emit(count);
    }
}

struct PeerEntry {
    pc: Arc<RTCPeerConnection>,
    pending: Vec<RTCIceCandidateInit>,
    has_remote: bool,
}

/// Shared audio track + signaling endpoint for one music session's bot.
pub struct BotPeers {
    track: Arc<TrackLocalStaticSample>,
    tx: mpsc::Sender<BotCmd>,
    shared: Arc<PeerShared>,
    closed: Arc<AtomicBool>,
    shutdown_notify: Arc<Notify>,
}

fn new_track() -> Arc<TrackLocalStaticSample> {
    Arc::new(TrackLocalStaticSample::new(
        RTCRtpCodecCapability {
            mime_type: MIME_TYPE_OPUS.to_owned(),
            clock_rate: 48_000,
            channels: 2,
            sdp_fmtp_line: "minptime=10;useinbandfec=1".to_owned(),
            rtcp_feedback: vec![],
        },
        MUSIC_TRACK_ID.to_owned(),
        MUSIC_STREAM_ID.to_owned(),
    ))
}

impl BotPeers {
    pub fn new(
        weak_state: Weak<AppState>,
        on_listeners_changed: Arc<dyn Fn(usize) + Send + Sync>,
    ) -> Arc<Self> {
        let track = new_track();
        let (tx, rx) = mpsc::channel::<BotCmd>(BOT_CMD_QUEUE_CAP);
        let shared = Arc::new(PeerShared {
            connected: Mutex::new(HashSet::new()),
            listeners: AtomicUsize::new(0),
            notify: Notify::new(),
            on_change: on_listeners_changed,
        });
        let closed = Arc::new(AtomicBool::new(false));
        let shutdown_notify = Arc::new(Notify::new());
        tokio::spawn(run_bot_task(
            rx,
            track.clone(),
            shared.clone(),
            weak_state,
            closed.clone(),
            shutdown_notify.clone(),
        ));
        Arc::new(Self {
            track,
            tx,
            shared,
            closed,
            shutdown_notify,
        })
    }

    /// The Opus track that the session's playout loop writes samples to.
    pub fn track(&self) -> Arc<TrackLocalStaticSample> {
        self.track.clone()
    }

    pub fn listener_count(&self) -> usize {
        self.shared.listeners.load(Ordering::SeqCst)
    }

    /// Resolves when the connected-listener count changes. `Notify` stores a
    /// permit, so a change between a count check and this await is not lost.
    pub async fn listener_changed(&self) {
        self.shared.notify.notified().await;
    }

    /// Forwards a signal from a human peer to the bot's signaling task.
    pub fn forward_signal(&self, from: &str, payload: Value) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        if self
            .tx
            .try_send(BotCmd::Signal {
                from: from.to_string(),
                payload,
            })
            .is_err()
        {
            tracing::debug!("music bot signaling queue is full; dropping signal");
        }
    }

    /// Drops a listener that left the voice room.
    pub fn remove_peer(&self, user_id: &str) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        if self
            .tx
            .try_send(BotCmd::RemovePeer {
                user_id: user_id.to_string(),
            })
            .is_err()
        {
            tracing::debug!("music bot signaling queue is full; dropping peer removal");
        }
    }

    pub fn shutdown(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.shutdown_notify.notify_one();
        let _ = self.tx.try_send(BotCmd::Shutdown);
    }
}

fn build_api() -> Result<webrtc::api::API, String> {
    let mut media = MediaEngine::default();
    media
        .register_default_codecs()
        .map_err(|e| format!("register codecs: {e}"))?;
    let mut registry = Registry::new();
    registry = register_default_interceptors(registry, &mut media)
        .map_err(|e| format!("register interceptors: {e}"))?;
    Ok(APIBuilder::new()
        .with_media_engine(media)
        .with_interceptor_registry(registry)
        .build())
}

fn send_signal(weak: &Weak<AppState>, to: &str, payload: Value) {
    if let Some(state) = weak.upgrade() {
        state.send_to_user(
            to,
            &json!({
                "type": "voice.signal",
                "from": MUSIC_BOT_ID,
                "payload": payload,
            }),
        );
    }
}

/// Checks whether the first audio m-line of an offer lets the answerer send
/// (`sendrecv` / `recvonly` / no direction attribute). Chrome clients always
/// offer their microphone transceiver as `sendrecv`.
fn offer_audio_can_send(sdp: &str) -> bool {
    let mut in_audio = false;
    for raw in sdp.lines() {
        let line = raw.trim();
        if line.starts_with("m=") {
            if in_audio {
                break;
            }
            in_audio = line.starts_with("m=audio");
            continue;
        }
        if in_audio
            && (line == "a=sendonly" || line == "a=inactive")
        {
            return false;
        }
    }
    true
}

async fn create_peer(
    from: &str,
    weak: &Weak<AppState>,
    cb_tx: &mpsc::UnboundedSender<BotCmd>,
    shared: &Arc<PeerShared>,
) -> Result<Arc<RTCPeerConnection>, String> {
    let api = build_api()?;
    let pc = Arc::new(
        api.new_peer_connection(RTCConfiguration::default())
            .await
            .map_err(|e| format!("new peer connection: {e}"))?,
    );

    // Trickle local ICE candidates to the human peer.
    {
        let weak = weak.clone();
        let from = from.to_string();
        pc.on_ice_candidate(Box::new(move |candidate| {
            let weak = weak.clone();
            let from = from.clone();
            Box::pin(async move {
                let Some(candidate) = candidate else {
                    return;
                };
                let Ok(mut init) = candidate.to_json() else {
                    return;
                };
                // The bot's answer bundles everything on m-line 0.
                init.sdp_mid = Some("0".to_string());
                init.sdp_mline_index = Some(0);
                send_signal(
                    &weak,
                    &from,
                    json!({ "kind": "candidate", "candidate": init }),
                );
            })
        }));
    }

    // Track connected listeners.
    {
        let shared = shared.clone();
        let tx = cb_tx.clone();
        let from = from.to_string();
        pc.on_peer_connection_state_change(Box::new(move |state| {
            let shared = shared.clone();
            let tx = tx.clone();
            let from = from.clone();
            Box::pin(async move {
                match state {
                    RTCPeerConnectionState::Connected => shared.set_connected(&from, true),
                    RTCPeerConnectionState::Disconnected => shared.set_connected(&from, false),
                    RTCPeerConnectionState::Failed | RTCPeerConnectionState::Closed => {
                        shared.set_connected(&from, false);
                        let _ = tx.send(BotCmd::PeerGone { user_id: from });
                    }
                    _ => {}
                }
            })
        }));
    }

    Ok(pc)
}

async fn drop_peer(
    peers: &mut HashMap<String, PeerEntry>,
    from: &str,
    shared: &Arc<PeerShared>,
) {
    if let Some(entry) = peers.remove(from) {
        let _ = entry.pc.close().await;
    }
    shared.set_connected(from, false);
}

#[allow(clippy::too_many_arguments)]
async fn handle_offer(
    peers: &mut HashMap<String, PeerEntry>,
    early: &mut HashMap<String, Vec<RTCIceCandidateInit>>,
    from: &str,
    payload: &Value,
    track: &Arc<TrackLocalStaticSample>,
    weak: &Weak<AppState>,
    tx: &mpsc::UnboundedSender<BotCmd>,
    shared: &Arc<PeerShared>,
) {
    let Some(sdp) = payload
        .get("sdp")
        .and_then(|s| s.get("sdp"))
        .and_then(|v| v.as_str())
    else {
        return;
    };
    if !offer_audio_can_send(sdp) {
        tracing::debug!("music bot ignoring an offer without an audio m-line it can send on");
        return;
    }
    let offer = match RTCSessionDescription::offer(sdp.to_string()) {
        Ok(o) => o,
        Err(e) => {
            tracing::debug!("music bot rejected malformed offer: {e}");
            return;
        }
    };

    // Reuse a live peer connection for renegotiation / ICE restart; recreate if gone.
    let mut reusable = false;
    if let Some(entry) = peers.get(from) {
        let st = entry.pc.connection_state();
        reusable = !matches!(
            st,
            RTCPeerConnectionState::Closed
                | RTCPeerConnectionState::Failed
                | RTCPeerConnectionState::Unspecified
        ) && entry.has_remote;
    }
    if !reusable {
        drop_peer(peers, from, shared).await;
        let pc = match create_peer(from, weak, tx, shared).await {
            Ok(pc) => pc,
            Err(e) => {
                tracing::warn!("music bot could not create peer: {e}");
                return;
            }
        };
        // Pre-add the outbound audio transceiver so webrtc-rs matches it with
        // the offer's first audio m-line (sendrecv) and binds our track to it.
        let track_dyn: Arc<dyn TrackLocal + Send + Sync> = track.clone();
        if let Err(e) = pc
            .add_transceiver_from_track(
                track_dyn,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Sendrecv,
                    send_encodings: vec![],
                }),
            )
            .await
        {
            tracing::debug!("music bot add_transceiver_from_track failed: {e}");
            let _ = pc.close().await;
            return;
        }
        peers.insert(
            from.to_string(),
            PeerEntry {
                pc,
                pending: Vec::new(),
                has_remote: false,
            },
        );
    }

    let Some(entry) = peers.get_mut(from) else {
        return;
    };
    let pc = entry.pc.clone();
    let is_new_peer = !entry.has_remote;

    if let Err(e) = pc.set_remote_description(offer).await {
        tracing::debug!("music bot set_remote_description failed: {e}");
        drop_peer(peers, from, shared).await;
        return;
    }
    entry.has_remote = true;

    if is_new_peer {
        // The transceiver that owns our track becomes sendonly; the screen
        // audio / video m-lines created from the remote offer become inactive.
        let transceivers = pc.get_transceivers().await;
        let mut configured = false;
        for tr in transceivers {
            let has_our_track = tr.sender().await.track().await.is_some();
            if has_our_track {
                tr.set_direction(RTCRtpTransceiverDirection::Sendonly).await;
                configured = true;
            } else {
                tr.set_direction(RTCRtpTransceiverDirection::Inactive).await;
            }
        }
        if !configured {
            tracing::debug!("music bot offer had no usable audio transceiver");
            drop_peer(peers, from, shared).await;
            return;
        }
    }

    // Flush candidates that arrived before the offer (and queued ones).
    let mut queued = early.remove(from).unwrap_or_default();
    if let Some(entry) = peers.get_mut(from) {
        queued.append(&mut entry.pending);
    }
    for cand in queued.into_iter().take(100) {
        if let Err(e) = pc.add_ice_candidate(cand).await {
            tracing::debug!("music bot add_ice_candidate (queued) failed: {e}");
        }
    }

    let answer = match pc.create_answer(None).await {
        Ok(a) => a,
        Err(e) => {
            tracing::debug!("music bot create_answer failed: {e}");
            drop_peer(peers, from, shared).await;
            return;
        }
    };
    if let Err(e) = pc.set_local_description(answer).await {
        tracing::debug!("music bot set_local_description failed: {e}");
        drop_peer(peers, from, shared).await;
        return;
    }
    if let Some(local) = pc.local_description().await {
        send_signal(
            weak,
            from,
            json!({
                "kind": "answer",
                "sdp": { "type": "answer", "sdp": local.sdp },
            }),
        );
    }
}

async fn handle_candidate(
    peers: &mut HashMap<String, PeerEntry>,
    early: &mut HashMap<String, Vec<RTCIceCandidateInit>>,
    from: &str,
    payload: &Value,
) {
    let Some(candidate_value) = payload.get("candidate") else {
        return;
    };
    let Ok(init) = serde_json::from_value::<RTCIceCandidateInit>(candidate_value.clone()) else {
        return;
    };
    if init.candidate.trim().is_empty() {
        return;
    }
    if let Some(entry) = peers.get_mut(from) {
        if entry.has_remote {
            let pc = entry.pc.clone();
            if let Err(e) = pc.add_ice_candidate(init).await {
                tracing::debug!("music bot add_ice_candidate failed: {e}");
            }
        } else if entry.pending.len() < 100 {
            entry.pending.push(init);
        }
    } else {
        let list = early.entry(from.to_string()).or_default();
        if list.len() < 100 {
            list.push(init);
        }
    }
}

async fn run_bot_task(
    mut rx: mpsc::Receiver<BotCmd>,
    track: Arc<TrackLocalStaticSample>,
    shared: Arc<PeerShared>,
    weak: Weak<AppState>,
    closed: Arc<AtomicBool>,
    shutdown_notify: Arc<Notify>,
) {
    let mut peers: HashMap<String, PeerEntry> = HashMap::new();
    let mut early: HashMap<String, Vec<RTCIceCandidateInit>> = HashMap::new();
    // Callbacks created inside this task enqueue `PeerGone` through this pair so
    // they do not need to own a `BotPeers` sender.
    let (cb_tx, mut cb_rx) = mpsc::unbounded_channel::<BotCmd>();
    loop {
        let cmd = tokio::select! {
            _ = shutdown_notify.notified() => break,
            cmd = rx.recv() => match cmd {
                Some(c) => c,
                None => break,
            },
            cmd = cb_rx.recv() => match cmd {
                Some(c) => c,
                None => break,
            },
        };
        match cmd {
            BotCmd::Signal { from, payload } => {
                if closed.load(Ordering::SeqCst) {
                    continue;
                }
                let kind = payload.get("kind").and_then(|v| v.as_str()).unwrap_or("");
                match kind {
                    "offer" => {
                        handle_offer(
                            &mut peers,
                            &mut early,
                            &from,
                            &payload,
                            &track,
                            &weak,
                            &cb_tx,
                            &shared,
                        )
                        .await;
                    }
                    "candidate" => {
                        handle_candidate(&mut peers, &mut early, &from, &payload).await;
                    }
                    // The bot is never the offerer; restart/renegotiate requests are
                    // answered when the human follows up with a fresh offer.
                    _ => {}
                }
            }
            BotCmd::RemovePeer { user_id } => {
                early.remove(&user_id);
                drop_peer(&mut peers, &user_id, &shared).await;
            }
            BotCmd::PeerGone { user_id } => {
                if let Some(entry) = peers.remove(&user_id) {
                    let _ = entry.pc.close().await;
                }
                shared.set_connected(&user_id, false);
            }
            BotCmd::Shutdown => {
                for (_, entry) in peers.drain() {
                    let _ = entry.pc.close().await;
                }
                early.clear();
                shared.clear();
                break;
            }
        }
    }
    // Ensure no peer resources survive the task.
    for (_, entry) in peers.drain() {
        let _ = entry.pc.close().await;
    }
    shared.clear();
}

/// Builds an Opus frame sample for `TrackLocalStaticSample` from encoded bytes.
pub fn opus_sample(encoded: Vec<u8>, duration: std::time::Duration) -> Sample {
    Sample {
        data: Bytes::from(encoded),
        duration,
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn audio_offer_direction_detection() {
        let sendrecv = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=sendrecv\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n";
        assert!(offer_audio_can_send(sendrecv));
        let recvonly = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=recvonly\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=sendonly\r\n";
        assert!(offer_audio_can_send(recvonly));
        let sendonly = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=sendonly\r\n";
        assert!(!offer_audio_can_send(sendonly));
        let inactive = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:0\r\na=inactive\r\n";
        assert!(!offer_audio_can_send(inactive));
        let no_audio = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendrecv\r\n";
        assert!(offer_audio_can_send(no_audio));
    }
}
