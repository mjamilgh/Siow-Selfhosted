//! Regenerates the synthetic Ogg Opus fixtures used by `e2e/music.e2e.mjs`.
//!
//! The files contain only generated sine tones (no copyrighted material) and
//! live under `e2e/fixtures/music/`:
//!   - `tone-long.ogg`: 60 s stereo tone with TITLE/ARTIST/artwork tags.
//!   - `evening.ogg`, `dawn.ogg`, `brief.ogg`: shorter tagged stereo tones
//!     used for queue and auto-advance steps.
//!   - `sine.wav`: 45 s mono 12 kHz PCM WAV (header supplies a real duration).
//!   - `radio.ogg`: 90 s stereo tone streamed with ICY metadata by the E2E
//!     fixture server.
//!
//! Usage: `cargo run --features host-edition --example gen_music_fixtures`

use std::path::PathBuf;

use opus_rs::{Application, OpusEncoder, Signal};

const SAMPLE_RATE: u32 = 48_000;
const FRAME: usize = 960; // 20 ms

/// Reuses the existing synthetic test image from `e2e/fixtures/photo.png`.
fn cover_png() -> Vec<u8> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("e2e")
        .join("fixtures")
        .join("photo.png");
    std::fs::read(&path).unwrap_or_else(|e| panic!("cannot read {}: {e}", path.display()))
}

fn base64(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn picture_block() -> Vec<u8> {
    let png = cover_png();
    let mut pic = Vec::new();
    pic.extend_from_slice(&3u32.to_le_bytes()); // front cover
    let mime = b"image/png";
    pic.extend_from_slice(&(mime.len() as u32).to_le_bytes());
    pic.extend_from_slice(mime);
    pic.extend_from_slice(&0u32.to_le_bytes()); // description length
    pic.extend_from_slice(&320u32.to_le_bytes()); // width
    pic.extend_from_slice(&240u32.to_le_bytes()); // height
    pic.extend_from_slice(&24u32.to_le_bytes()); // depth
    pic.extend_from_slice(&0u32.to_le_bytes()); // colors
    pic.extend_from_slice(&(png.len() as u32).to_le_bytes());
    pic.extend_from_slice(&png);
    pic
}

fn make_ogg_opus(
    seconds: f32,
    freq: f32,
    bitrate_bps: i32,
    comments: &[(&str, String)],
) -> Vec<u8> {
    let frames = (seconds * 50.0).round() as usize;
    let mut encoder = OpusEncoder::new(SAMPLE_RATE as i32, 2, Application::Audio).unwrap();
    encoder.set_signal(Signal::Music);
    encoder.bitrate_bps = bitrate_bps;

    let mut buf = Vec::new();
    {
        let mut writer = ogg::PacketWriter::new(&mut buf);
        let mut head = Vec::new();
        head.extend_from_slice(b"OpusHead");
        head.push(1); // version
        head.push(2); // channels
        head.extend_from_slice(&312u16.to_le_bytes()); // pre-skip
        head.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
        head.extend_from_slice(&0i16.to_le_bytes()); // output gain
        head.push(0); // channel mapping family
        writer
            .write_packet(head, 0x51f1, ogg::PacketWriteEndInfo::EndPage, 0)
            .unwrap();

        let mut tags = Vec::new();
        tags.extend_from_slice(b"OpusTags");
        let vendor = b"siow-e2e-fixture";
        tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
        tags.extend_from_slice(vendor);
        tags.extend_from_slice(&(comments.len() as u32).to_le_bytes());
        for (key, value) in comments {
            let entry = format!("{key}={value}");
            tags.extend_from_slice(&(entry.len() as u32).to_le_bytes());
            tags.extend_from_slice(entry.as_bytes());
        }
        writer
            .write_packet(tags, 0x51f1, ogg::PacketWriteEndInfo::EndPage, 0)
            .unwrap();

        let mut phase = 0.0f32;
        let step = 2.0 * std::f32::consts::PI * freq / SAMPLE_RATE as f32;
        let mut pcm = vec![0f32; FRAME * 2];
        let mut out = vec![0u8; 4000];
        for i in 0..frames {
            for f in 0..FRAME {
                let s = (phase + f as f32 * step).sin() * 0.4;
                pcm[f * 2] = s;
                pcm[f * 2 + 1] = s;
            }
            phase += FRAME as f32 * step;
            let n = encoder.encode(&pcm, FRAME, &mut out).unwrap();
            let granule = ((i + 1) * FRAME) as u64;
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

fn make_wav(rate: u32, seconds: f32, freq: f32) -> Vec<u8> {
    let samples = (rate as f32 * seconds).round() as usize;
    let data_len = samples * 2;
    let mut out = Vec::with_capacity(44 + data_len);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&((36 + data_len) as u32).to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes()); // byte rate
    out.extend_from_slice(&2u16.to_le_bytes()); // block align
    out.extend_from_slice(&16u16.to_le_bytes()); // bits per sample
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_len as u32).to_le_bytes());
    for i in 0..samples {
        let t = i as f32 / rate as f32;
        let s = (2.0 * std::f32::consts::PI * freq * t).sin() * 0.35;
        out.extend_from_slice(&((s * 32767.0) as i16).to_le_bytes());
    }
    out
}

fn main() {
    let out_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("e2e")
        .join("fixtures")
        .join("music");
    std::fs::create_dir_all(&out_dir).unwrap();

    let ensemble = "Siow Test Ensemble".to_string();
    let files: Vec<(&str, Vec<u8>)> = vec![
        (
            "tone-long.ogg",
            make_ogg_opus(
                60.0,
                440.0,
                64_000,
                &[
                    ("TITLE", "Midnight Tone".to_string()),
                    ("ARTIST", ensemble.clone()),
                    ("METADATA_BLOCK_PICTURE", base64(&picture_block())),
                ],
            ),
        ),
        (
            "evening.ogg",
            make_ogg_opus(
                30.0,
                523.25,
                48_000,
                &[
                    ("TITLE", "Evening Glow".to_string()),
                    ("ARTIST", ensemble.clone()),
                ],
            ),
        ),
        (
            "dawn.ogg",
            make_ogg_opus(
                30.0,
                659.25,
                48_000,
                &[
                    ("TITLE", "Dawn Drift".to_string()),
                    ("ARTIST", ensemble.clone()),
                ],
            ),
        ),
        (
            "brief.ogg",
            make_ogg_opus(
                4.0,
                880.0,
                48_000,
                &[
                    ("TITLE", "Quick Chime".to_string()),
                    ("ARTIST", ensemble.clone()),
                ],
            ),
        ),
        ("sine.wav", make_wav(12_000, 45.0, 440.0)),
        (
            "radio.ogg",
            make_ogg_opus(90.0, 330.0, 24_000, &[("TITLE", "Radio Fixture".to_string())]),
        ),
    ];
    for (name, bytes) in files {
        let path = out_dir.join(name);
        std::fs::write(&path, &bytes).unwrap();
        println!("{} bytes -> {}", bytes.len(), path.display());
    }
}
