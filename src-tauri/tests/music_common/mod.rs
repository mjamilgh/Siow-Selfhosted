//! Shared fixtures, server harness and WebRTC listener helpers for the music
//! integration tests. Everything here talks to a real embedded server over
//! real HTTP, WebSocket and WebRTC connections and serves audio from a local
//! fixture HTTP server through the test-only music hooks.
#![allow(dead_code)]

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
pub use siow_lib::server::models::MUSIC_BOT_ID;
use siow_lib::server::models::{BootstrapOwner, MusicOptions, MusicTestHooks, ServerOptions};
use siow_lib::server::music_audio::opus_packet_samples;
use siow_lib::server::{start_server, ServerHandle};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::connect_async;
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::MediaEngine;
use webrtc::api::APIBuilder;
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::rtp_transceiver::rtp_codec::RTPCodecType;
use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
use webrtc::rtp_transceiver::RTCRtpTransceiverInit;
use webrtc::track::track_remote::TrackRemote;

pub const OWNER_USER: &str = "owner";
pub const OWNER_PASS: &str = "owner-password-123";
pub const FIXTURE_HOST: &str = "music.test";

// ------------------------------------------------------------------ fixtures

#[derive(Clone, Default)]
pub struct FixedRoute {
    pub status: u16,
    pub content_type: String,
    pub body: Vec<u8>,
    pub extra_headers: Vec<(String, String)>,
    /// Body chunk size (0 = 8192 bytes).
    pub chunk_size: usize,
    /// Optional delay between body chunks (simulates slow streaming).
    pub chunk_delay_ms: u64,
    /// Omit `Content-Length` so the body is a continuous stream.
    pub no_content_length: bool,
    /// Advertise a different Content-Length than the bytes actually sent
    /// (simulates a connection cut mid-transfer).
    pub declared_length: Option<usize>,
}

impl FixedRoute {
    pub fn ok(content_type: &str, body: Vec<u8>) -> Self {
        Self {
            status: 200,
            content_type: content_type.to_string(),
            body,
            ..Default::default()
        }
    }

    pub fn status(status: u16, content_type: &str, body: &[u8]) -> Self {
        Self {
            status,
            content_type: content_type.to_string(),
            body: body.to_vec(),
            ..Default::default()
        }
    }

    pub fn header(mut self, name: &str, value: &str) -> Self {
        self.extra_headers.push((name.to_string(), value.to_string()));
        self
    }
}

#[derive(Clone)]
pub enum Route {
    Fixed(FixedRoute),
}

pub type Routes = Arc<Mutex<HashMap<String, Route>>>;

pub fn new_routes() -> Routes {
    Arc::new(Mutex::new(HashMap::new()))
}

pub fn add_route(routes: &Routes, path: &str, route: FixedRoute) {
    routes.lock().unwrap().insert(path.to_string(), Route::Fixed(route));
}

pub async fn spawn_fixture(routes: Routes) -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let routes = routes.clone();
            tokio::spawn(serve_fixture_conn(stream, routes));
        }
    });
    addr
}

async fn serve_fixture_conn(mut stream: TcpStream, routes: Routes) {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 1024];
    let path = loop {
        match stream.read(&mut tmp).await {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&buf[..pos]).to_string();
                    let mut parts = head.lines().next().unwrap_or("").split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("").to_string();
                    if method != "GET" {
                        let _ = stream
                            .write_all(b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                            .await;
                        return;
                    }
                    break path;
                }
                if buf.len() > 16 * 1024 {
                    return;
                }
            }
            Err(_) => return,
        }
    };
    let lookup = path.split('?').next().unwrap_or(path.as_str()).to_string();
    let route = routes.lock().unwrap().get(&lookup).cloned();
    let Some(Route::Fixed(route)) = route else {
        let body = b"not found";
        let _ = stream
            .write_all(
                format!(
                    "HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
                .as_bytes(),
            )
            .await;
        let _ = stream.write_all(body).await;
        return;
    };
    let reason = match route.status {
        200 => "OK",
        302 => "Found",
        404 => "Not Found",
        500 => "Internal Server Error",
        _ => "Status",
    };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nConnection: close\r\n",
        route.status, reason, route.content_type
    );
    for (k, v) in &route.extra_headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    if !route.no_content_length {
        let len = route.declared_length.unwrap_or(route.body.len());
        head.push_str(&format!("Content-Length: {len}\r\n"));
    }
    head.push_str("\r\n");
    if stream.write_all(head.as_bytes()).await.is_err() {
        return;
    }
    let chunk_size = if route.chunk_size == 0 { 8192 } else { route.chunk_size };
    for chunk in route.body.chunks(chunk_size) {
        if stream.write_all(chunk).await.is_err() {
            return;
        }
        if route.chunk_delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(route.chunk_delay_ms)).await;
        }
    }
    let _ = stream.shutdown().await;
}

/// 16-bit PCM WAV with a continuous sine tone.
pub fn make_wav(sample_rate: u32, channels: u16, seconds: f32, freq: f32) -> Vec<u8> {
    let frames = (sample_rate as f32 * seconds) as usize;
    let data_len = frames * channels as usize * 2;
    let mut out = Vec::with_capacity(44 + data_len);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data_len) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * channels as u32 * 2).to_le_bytes());
    out.extend_from_slice(&(channels * 2).to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_len as u32).to_le_bytes());
    let mut phase = 0.0f32;
    let step = 2.0 * std::f32::consts::PI * freq / sample_rate as f32;
    for _ in 0..frames {
        let s = (phase.sin() * 0.5 * 32767.0) as i16;
        phase += step;
        for _ in 0..channels {
            out.extend_from_slice(&s.to_le_bytes());
        }
    }
    out
}

/// Generates a stereo 48 kHz Ogg Opus stream of a continuous sine tone.
pub fn make_ogg_opus(seconds: f32, freq: f32) -> Vec<u8> {
    let frames = (seconds * 50.0).round() as usize; // 20 ms frames
    let mut encoder = opus_rs::OpusEncoder::new(48_000, 2, opus_rs::Application::Audio).unwrap();
    encoder.set_signal(opus_rs::Signal::Music);
    encoder.bitrate_bps = 96_000;
    let mut buf = Vec::new();
    {
        let mut writer = ogg::PacketWriter::new(&mut buf);
        let mut head = Vec::new();
        head.extend_from_slice(b"OpusHead");
        head.push(1); // version
        head.push(2); // channels
        head.extend_from_slice(&0u16.to_le_bytes()); // pre-skip
        head.extend_from_slice(&48_000u32.to_le_bytes());
        head.extend_from_slice(&0i16.to_le_bytes()); // output gain
        head.push(0); // channel mapping family
        writer
            .write_packet(head, 0x51f1, ogg::PacketWriteEndInfo::EndPage, 0)
            .unwrap();
        let mut tags = Vec::new();
        tags.extend_from_slice(b"OpusTags");
        let vendor = b"siow-test";
        tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
        tags.extend_from_slice(vendor);
        tags.extend_from_slice(&0u32.to_le_bytes());
        writer
            .write_packet(tags, 0x51f1, ogg::PacketWriteEndInfo::EndPage, 0)
            .unwrap();

        let mut phase = 0.0f32;
        let step = 2.0 * std::f32::consts::PI * freq / 48_000.0;
        let mut pcm = vec![0f32; 960 * 2];
        let mut out = vec![0u8; 4000];
        for i in 0..frames {
            for f in 0..960 {
                let s = (phase + f as f32 * step).sin() * 0.5;
                pcm[f * 2] = s;
                pcm[f * 2 + 1] = s;
            }
            phase += 960.0 * step;
            let n = encoder.encode(&pcm, 960, &mut out).unwrap();
            let granule = ((i + 1) * 960) as u64;
            let end = if i + 1 == frames {
                ogg::PacketWriteEndInfo::EndStream
            } else {
                ogg::PacketWriteEndInfo::NormalPacket
            };
            writer
                .write_packet(out[..n].to_vec(), 0x51f1, end, granule)
                .unwrap();
        }
    }
    buf
}

/// Interleaves ICY metadata blocks into an Ogg Opus byte stream, changing the
/// `StreamTitle` at the supplied byte offsets (in output audio bytes).
pub fn interleave_icy(audio: &[u8], metaint: usize, changes: &[(usize, &str)]) -> Vec<u8> {
    let mut out = Vec::with_capacity(audio.len() + audio.len() / metaint * 64);
    let mut pos = 0usize;
    let mut current = "";
    let mut change_idx = 0usize;
    while pos < audio.len() {
        let end = (pos + metaint).min(audio.len());
        out.extend_from_slice(&audio[pos..end]);
        pos = end;
        if pos >= audio.len() {
            break;
        }
        while change_idx < changes.len() && changes[change_idx].0 <= pos {
            current = changes[change_idx].1;
            change_idx += 1;
        }
        if current.is_empty() {
            out.push(0);
        } else {
            let text = format!("StreamTitle='{current}';");
            let bytes = text.as_bytes();
            let blocks = bytes.len().div_ceil(16);
            out.push(blocks as u8);
            out.extend_from_slice(bytes);
            out.resize(out.len() + blocks * 16 - bytes.len(), 0);
        }
    }
    out
}

pub fn music_options() -> MusicOptions {
    MusicOptions {
        max_sessions: 2,
        allow_http_hosts: vec![FIXTURE_HOST.to_string()],
        jamendo_client_id: None,
        test_hooks: MusicTestHooks {
            allow_private_network: true,
            resolver_overrides: vec![(
                FIXTURE_HOST.to_string(),
                vec![IpAddr::from([127, 0, 0, 1])],
            )],
            read_timeout_ms: Some(4000),
            provider_overrides: vec![],
            search_ttl_ms: None,
        },
    }
}

pub fn music_options_max_sessions(max_sessions: usize) -> MusicOptions {
    let mut opts = music_options();
    opts.max_sessions = max_sessions;
    opts
}

// -------------------------------------------------------------- test server

pub struct TestServer {
    pub handle: ServerHandle,
    pub base: String,
    pub _dir: TempDir,
}

impl TestServer {
    pub async fn start(music: MusicOptions) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let options = ServerOptions {
            data_dir: dir.path().join("data"),
            bind_addr: "127.0.0.1".into(),
            port: 0,
            server_name: "Music Test Siow".into(),
            public_endpoint: None,
            max_users: 5,
            max_upload_bytes: 1024 * 1024,
            tls_cert: None,
            tls_key: None,
            bootstrap_owner: Some(BootstrapOwner {
                username: OWNER_USER.into(),
                display_name: "Owner".into(),
                password: OWNER_PASS.into(),
            }),
            music,
            gifs: Default::default(),
            profile: Default::default(),
        };
        let handle = start_server(options).await.expect("server should start");
        let base = handle.info.local_url.clone();
        Self {
            handle,
            base,
            _dir: dir,
        }
    }
}

pub fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(20))
        .build()
        .unwrap()
}

pub async fn login(client: &reqwest::Client, base: &str, username: &str, password: &str) -> Value {
    let res = client
        .post(format!("{base}/api/auth/login"))
        .json(&json!({ "username": username, "password": password }))
        .send()
        .await
        .unwrap();
    let status = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    assert_eq!(status, 200, "login for {username} failed: {body}");
    body
}

/// Creates an unlimited invite and registers a new member account, returning
/// the login response (`token`, `user`).
pub async fn register_member(
    client: &reqwest::Client,
    base: &str,
    owner_token: &str,
    username: &str,
    display_name: &str,
) -> Value {
    let res = client
        .post(format!("{base}/api/invites"))
        .bearer_auth(owner_token)
        .json(&json!({ "max_uses": 0 }))
        .send()
        .await
        .unwrap();
    let status = res.status();
    let inv: Value = res.json().await.unwrap_or(Value::Null);
    assert_eq!(status, 200, "invite creation failed: {inv}");
    let code = inv["code"].as_str().unwrap().to_string();
    let res = client
        .post(format!("{base}/api/auth/register"))
        .json(&json!({
            "invite_code": code,
            "username": username,
            "display_name": display_name,
            "password": "member-password-123",
        }))
        .send()
        .await
        .unwrap();
    let status = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    assert_eq!(status, 200, "registration for {username} failed: {body}");
    body
}

pub async fn create_voice_channel(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    name: &str,
) -> String {
    let res = client
        .post(format!("{base}/api/channels"))
        .bearer_auth(token)
        .json(&json!({ "name": name, "kind": "voice" }))
        .send()
        .await
        .unwrap();
    let status = res.status();
    let body: Value = res.json().await.unwrap_or(Value::Null);
    assert_eq!(status, 200, "create channel failed: {body}");
    body["id"].as_str().unwrap().to_string()
}

pub async fn music_post(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    channel_id: &str,
    body: Value,
) -> (u16, Value) {
    let res = client
        .post(format!("{base}/api/channels/{channel_id}/music"))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .unwrap();
    let status = res.status().as_u16();
    let body = res.json().await.unwrap_or(Value::Null);
    (status, body)
}

pub async fn music_get(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    channel_id: &str,
) -> (u16, Value) {
    let res = client
        .get(format!("{base}/api/channels/{channel_id}/music"))
        .bearer_auth(token)
        .send()
        .await
        .unwrap();
    let status = res.status().as_u16();
    let body = res.json().await.unwrap_or(Value::Null);
    (status, body)
}

// -------------------------------------------------------------- WS test client

pub struct WsClient {
    pub tx: mpsc::UnboundedSender<Value>,
    pub rx: mpsc::UnboundedReceiver<Value>,
    pub seen: Vec<Value>,
    pub peer: Option<Arc<RTCPeerConnection>>,
    pub answer_sdp: Option<String>,
    /// Dropping this sender (including by dropping the whole `WsClient`) makes
    /// the outbound task drop the WebSocket sink, closing the connection even
    /// when cloned `tx` handles are still held by ICE callbacks.
    _close_tx: tokio::sync::oneshot::Sender<()>,
    remote_desc_set: bool,
    pending_candidates: Vec<RTCIceCandidateInit>,
}

impl WsClient {
    pub async fn connect(base: &str, token: &str) -> Self {
        let url = format!("{}/ws?token={}", base.replace("http://", "ws://"), token);
        let (ws, _) = connect_async(url).await.expect("ws connect");
        let (mut sink, mut stream) = ws.split();
        let (tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
        let (close_tx, mut close_rx) = tokio::sync::oneshot::channel::<()>();
        let (in_tx, rx) = mpsc::unbounded_channel::<Value>();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut close_rx => break,
                    msg = out_rx.recv() => {
                        let Some(v) = msg else { break };
                        if sink
                            .send(WsMessage::Text(v.to_string().into()))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
        });
        tokio::spawn(async move {
            while let Some(Ok(msg)) = stream.next().await {
                if let WsMessage::Text(t) = msg {
                    if let Ok(v) = serde_json::from_str::<Value>(&t) {
                        if in_tx.send(v).is_err() {
                            break;
                        }
                    }
                }
            }
        });
        Self {
            tx,
            rx,
            seen: Vec::new(),
            peer: None,
            answer_sdp: None,
            _close_tx: close_tx,
            remote_desc_set: false,
            pending_candidates: Vec::new(),
        }
    }

    pub fn send(&self, v: Value) {
        let _ = self.tx.send(v);
    }

    async fn apply_bot_signal(&mut self, v: &Value) {
        let Some(pc) = self.peer.clone() else {
            return;
        };
        match v["payload"]["kind"].as_str() {
            Some("answer") => {
                if let Some(sdp) = v["payload"]["sdp"]["sdp"].as_str() {
                    if let Ok(desc) = RTCSessionDescription::answer(sdp.to_string()) {
                        if self.answer_sdp.is_none() {
                            self.answer_sdp = Some(sdp.to_string());
                        }
                        if pc.set_remote_description(desc).await.is_ok() {
                            self.remote_desc_set = true;
                            let pending: Vec<RTCIceCandidateInit> =
                                self.pending_candidates.drain(..).collect();
                            for c in pending {
                                let _ = pc.add_ice_candidate(c).await;
                            }
                        }
                    }
                }
            }
            Some("candidate") => {
                if let Ok(init) =
                    serde_json::from_value::<RTCIceCandidateInit>(v["payload"]["candidate"].clone())
                {
                    if self.remote_desc_set {
                        let _ = pc.add_ice_candidate(init).await;
                    } else {
                        self.pending_candidates.push(init);
                    }
                }
            }
            _ => {}
        }
    }

    /// Processes one received WS event: routes bot signaling to the attached
    /// WebRTC peer, records the event in `seen` and returns it.
    pub async fn handle_event(&mut self, v: Value) -> Value {
        if v["type"] == "voice.signal" && v["from"] == MUSIC_BOT_ID {
            self.apply_bot_signal(&v).await;
        }
        self.seen.push(v.clone());
        v
    }

    pub async fn wait_for<F: Fn(&Value) -> bool>(
        &mut self,
        what: &str,
        timeout: Duration,
        pred: F,
    ) -> Value {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                panic!(
                    "timed out waiting for {what}; seen tail: {:?}",
                    self.seen.iter().rev().take(14).collect::<Vec<_>>()
                );
            }
            let step = (deadline - now).min(Duration::from_millis(25));
            match tokio::time::timeout(step, self.rx.recv()).await {
                Ok(Some(v)) => {
                    let v = self.handle_event(v).await;
                    if pred(&v) {
                        return v;
                    }
                }
                Ok(None) => panic!("websocket closed while waiting for {what}"),
                Err(_) => {}
            }
        }
    }

    /// Waits for a music event of the given type on `channel_id`.
    pub async fn wait_music(&mut self, channel_id: &str, kind: &str, timeout: Duration) -> Value {
        let cid = channel_id.to_string();
        let kind = kind.to_string();
        self.wait_for(&format!("{kind} on {cid}"), timeout, move |v| {
            v["type"] == kind.as_str() && v["channel_id"] == cid.as_str()
        })
        .await
    }

    /// Waits for a music event of the given type with a custom predicate.
    pub async fn wait_music_where<F: Fn(&Value) -> bool>(
        &mut self,
        channel_id: &str,
        kind: &str,
        what: &str,
        timeout: Duration,
        pred: F,
    ) -> Value {
        let cid = channel_id.to_string();
        let kind = kind.to_string();
        self.wait_for(&format!("{kind} ({what}) on {cid}"), timeout, move |v| {
            v["type"] == kind.as_str() && v["channel_id"] == cid.as_str() && pred(v)
        })
        .await
    }

    /// Waits for an `error` event carrying `code == "music_error"` whose
    /// `reason` equals `reason`.
    pub async fn wait_music_error(&mut self, timeout: Duration, reason: &str) -> Value {
        let reason = reason.to_string();
        self.wait_for(
            &format!("music_error reason={reason}"),
            timeout,
            move |v| {
                v["type"] == "error" && v["code"] == "music_error" && v["reason"] == reason.as_str()
            },
        )
        .await
    }

    /// Collects events for `ms` milliseconds (still servicing bot signaling).
    pub async fn drain_for(&mut self, ms: u64) -> Vec<Value> {
        let deadline = tokio::time::Instant::now() + Duration::from_millis(ms);
        let mut out = Vec::new();
        loop {
            let now = tokio::time::Instant::now();
            if now >= deadline {
                break;
            }
            let step = (deadline - now).min(Duration::from_millis(20));
            match tokio::time::timeout(step, self.rx.recv()).await {
                Ok(Some(v)) => {
                    let v = self.handle_event(v).await;
                    out.push(v);
                }
                Ok(None) => break,
                Err(_) => {}
            }
        }
        out
    }

    /// Pumps signaling until the attached peer reaches `connected` (or fails).
    pub async fn wait_peer_connected(&mut self, timeout: Duration) {
        let pc = self.peer.clone().expect("attach a listener peer first");
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let state = pc.connection_state();
            if state == RTCPeerConnectionState::Connected {
                return;
            }
            assert!(
                state != RTCPeerConnectionState::Failed && state != RTCPeerConnectionState::Closed,
                "peer connection entered {state:?}; seen tail: {:?}",
                self.seen.iter().rev().take(10).collect::<Vec<_>>()
            );
            assert!(
                tokio::time::Instant::now() < deadline,
                "peer connection did not connect in time (state {state:?})"
            );
            match tokio::time::timeout(Duration::from_millis(20), self.rx.recv()).await {
                Ok(Some(v)) => {
                    self.handle_event(v).await;
                }
                Ok(None) => panic!("websocket closed while connecting peer"),
                Err(_) => {}
            }
        }
    }
}

// ------------------------------------------------------- WebRTC test listener

#[derive(Default)]
pub struct ListenerStats {
    pub frames: usize,
    pub loud_frames: usize,
    pub max_rms: f32,
}

async fn build_listener_peer() -> (Arc<RTCPeerConnection>, mpsc::UnboundedReceiver<Arc<TrackRemote>>) {
    let mut media = MediaEngine::default();
    media.register_default_codecs().unwrap();
    let mut registry = webrtc::interceptor::registry::Registry::new();
    registry = register_default_interceptors(registry, &mut media).unwrap();
    let api = APIBuilder::new()
        .with_media_engine(media)
        .with_interceptor_registry(registry)
        .build();
    let pc = Arc::new(
        api.new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap(),
    );
    let (track_tx, track_rx) = mpsc::unbounded_channel();
    pc.on_track(Box::new(move |track, _receiver, _transceiver| {
        let track_tx = track_tx.clone();
        Box::pin(async move {
            let _ = track_tx.send(track);
        })
    }));
    let init = || RTCRtpTransceiverInit {
        direction: RTCRtpTransceiverDirection::Sendrecv,
        send_encodings: vec![],
    };
    // Same shape as the Siow browser client: two audio + one video
    // `sendrecv` transceivers.
    pc.add_transceiver_from_kind(RTPCodecType::Audio, Some(init()))
        .await
        .unwrap();
    pc.add_transceiver_from_kind(RTPCodecType::Audio, Some(init()))
        .await
        .unwrap();
    pc.add_transceiver_from_kind(RTPCodecType::Video, Some(init()))
        .await
        .unwrap();
    (pc, track_rx)
}

/// Builds a browser-like listener peer, wires its ICE candidates to the bot
/// over `ws`, and starts decoding incoming Opus RTP audio frames into stats.
pub async fn attach_listener(ws: &mut WsClient) -> (Arc<RTCPeerConnection>, Arc<Mutex<ListenerStats>>) {
    let (pc, mut track_rx) = build_listener_peer().await;
    let ws_tx = ws.tx.clone();
    pc.on_ice_candidate(Box::new(move |candidate| {
        let ws_tx = ws_tx.clone();
        Box::pin(async move {
            if let Some(c) = candidate {
                if let Ok(init) = c.to_json() {
                    let _ = ws_tx.send(json!({
                        "type": "voice.signal",
                        "target": MUSIC_BOT_ID,
                        "payload": { "kind": "candidate", "candidate": init },
                    }));
                }
            }
        })
    }));
    ws.peer = Some(pc.clone());
    let stats = Arc::new(Mutex::new(ListenerStats::default()));
    let stats_task = stats.clone();
    tokio::spawn(async move {
        let Some(track) = track_rx.recv().await else {
            return;
        };
        let mut decoder = opus_rs::OpusDecoder::new(48_000, 2).unwrap();
        let mut pcm = vec![0f32; 5760 * 2];
        let mut last_frame: Option<Vec<f32>> = None;
        while let Ok((packet, _attrs)) = track.read_rtp().await {
            let Some(fs) = opus_packet_samples(&packet.payload) else {
                continue;
            };
            if fs == 0 || fs > 5760 {
                continue;
            }
            let decoded = match decoder.decode(&packet.payload, fs, &mut pcm[..fs * 2]) {
                Ok(n) if n > 0 => n,
                _ => continue,
            };
            let slice = &pcm[..decoded * 2];
            let rms = (slice.iter().map(|s| s * s).sum::<f32>() / slice.len() as f32).sqrt();
            let mut s = stats_task.lock().unwrap();
            s.frames += 1;
            if rms > 0.05 {
                s.loud_frames += 1;
            }
            if rms > s.max_rms {
                s.max_rms = rms;
            }
            last_frame = Some(slice.to_vec());
        }
        let _ = last_frame;
    });
    (pc, stats)
}

/// Sends the listener's SDP offer to the music bot.
pub async fn send_listener_offer(pc: &Arc<RTCPeerConnection>, ws: &WsClient) -> String {
    let offer = pc.create_offer(None).await.unwrap();
    let sdp = offer.sdp.clone();
    pc.set_local_description(offer).await.unwrap();
    ws.send(json!({
        "type": "voice.signal",
        "target": MUSIC_BOT_ID,
        "payload": { "kind": "offer", "sdp": { "type": "offer", "sdp": sdp } },
    }));
    sdp
}

pub fn audio_mline(sdp: &str) -> String {
    let mut out = String::new();
    let mut in_audio = false;
    for line in sdp.lines() {
        if line.starts_with("m=") {
            if in_audio {
                break;
            }
            in_audio = line.starts_with("m=audio");
        }
        if in_audio {
            out.push_str(line);
            out.push('\n');
        }
    }
    out
}

pub fn fixture_url(addr: SocketAddr, path: &str) -> String {
    format!("http://{FIXTURE_HOST}:{}{}", addr.port(), path)
}

/// Extracts the `state` snapshot revision and checks basic event invariants.
pub fn assert_music_event(event: &Value, channel_id: &str, expected_type: &str) -> u64 {
    assert_eq!(event["type"], expected_type, "unexpected event: {event}");
    assert_eq!(event["channel_id"], channel_id);
    let rev = event["revision"].as_u64().expect("event revision");
    assert!(rev > 0, "event revision must be positive");
    assert_eq!(event["state"]["revision"], rev, "snapshot revision must match event revision");
    assert_eq!(event["state"]["channel_id"], channel_id);
    rev
}
