//! Generates the untagged synthetic Ogg Opus fixture used by
//! `e2e/music.e2e.mjs` for provider/resolved tracks.
//!
//! The older fixtures under `e2e/fixtures/music/` carry Vorbis comments
//! (TITLE/ARTIST/artwork). Provider results in the browser E2E are expected to
//! keep the catalog's title/artist while the audio plays, so this fixture has
//! no comment tags. It contains only a generated 440 Hz sine tone (no
//! copyrighted material) and is written to:
//!   `e2e/fixtures/music/commands/untagged-120s.ogg`
//!
//! Usage: `cargo run --features host-edition --example gen_music_command_fixtures`

use std::path::PathBuf;

use opus_rs::{Application, OpusEncoder, Signal};

const SAMPLE_RATE: u32 = 48_000;
const FRAME: usize = 960; // 20 ms

fn make_ogg_opus(seconds: f32, freq: f32, bitrate_bps: i32) -> Vec<u8> {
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
        let vendor = b"siow-e2e-command-fixture";
        tags.extend_from_slice(&(vendor.len() as u32).to_le_bytes());
        tags.extend_from_slice(vendor);
        tags.extend_from_slice(&0u32.to_le_bytes()); // no comments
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

fn main() {
    let out_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("e2e")
        .join("fixtures")
        .join("music")
        .join("commands");
    std::fs::create_dir_all(&out_dir).unwrap();
    let bytes = make_ogg_opus(120.0, 440.0, 48_000);
    let path = out_dir.join("untagged-120s.ogg");
    std::fs::write(&path, &bytes).unwrap();
    println!("{} bytes -> {}", bytes.len(), path.display());
}
