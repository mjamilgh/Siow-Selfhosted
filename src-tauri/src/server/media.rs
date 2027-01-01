//! Server-side image/GIF sniffing and structural validation.
//!
//! Nothing here trusts a client supplied extension or MIME type. We inspect the
//! magic bytes and walk the container structure with strict bounds checks while
//! streaming from disk, enforcing explicit structural limits on dimensions,
//! pixel count, frame count and animation duration. There is intentionally no
//! application-level byte ceiling for GIFs or emoji images: uploads are never
//! buffered in memory and validation reads the stored file in bounded chunks.

use std::fmt;
use std::fs::File;
use std::io::{Cursor, Read, Seek, SeekFrom};
use std::path::Path;

pub const MAX_GIF_DIM: u32 = 1280;
pub const MAX_GIF_FRAMES: u32 = 600;
pub const MAX_GIF_PIXELS: u64 = 40_000_000;
pub const MAX_GIF_DURATION_MS: u64 = 60_000;

pub const MAX_EMOJI_DIM: u32 = 256;
pub const MAX_EMOJI_FRAMES: u32 = 120;
pub const MAX_EMOJI_PIXELS: u64 = 8_000_000;
pub const MAX_EMOJI_DURATION_MS: u64 = 10_000;

const IO_BUF: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Png,
    Gif,
    WebP,
}

impl MediaKind {
    pub fn mime(self) -> &'static str {
        match self {
            MediaKind::Png => "image/png",
            MediaKind::Gif => "image/gif",
            MediaKind::WebP => "image/webp",
        }
    }
    pub fn ext(self) -> &'static str {
        match self {
            MediaKind::Png => "png",
            MediaKind::Gif => "gif",
            MediaKind::WebP => "webp",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ImageInfo {
    pub kind: MediaKind,
    pub width: u32,
    pub height: u32,
    pub animated: bool,
    pub frames: u32,
    pub duration_ms: u64,
}

#[derive(Debug, Clone)]
pub struct Limits {
    pub max_dim: u32,
    pub max_frames: u32,
    pub max_pixels: u64,
    pub max_duration_ms: u64,
}

impl Limits {
    pub fn gif() -> Self {
        Self {
            max_dim: MAX_GIF_DIM,
            max_frames: MAX_GIF_FRAMES,
            max_pixels: MAX_GIF_PIXELS,
            max_duration_ms: MAX_GIF_DURATION_MS,
        }
    }
    pub fn emoji() -> Self {
        Self {
            max_dim: MAX_EMOJI_DIM,
            max_frames: MAX_EMOJI_FRAMES,
            max_pixels: MAX_EMOJI_PIXELS,
            max_duration_ms: MAX_EMOJI_DURATION_MS,
        }
    }
}

#[derive(Debug, Clone)]
pub struct MediaError(pub String);

impl fmt::Display for MediaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

fn err(msg: impl Into<String>) -> MediaError {
    MediaError(msg.into())
}

pub fn sniff_kind(data: &[u8]) -> Option<MediaKind> {
    if data.len() >= 8 && data[..8] == [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Some(MediaKind::Png);
    }
    if data.len() >= 6 && (&data[..6] == b"GIF87a" || &data[..6] == b"GIF89a") {
        return Some(MediaKind::Gif);
    }
    if data.len() >= 12 && &data[..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        return Some(MediaKind::WebP);
    }
    None
}

fn be_u32(data: &[u8], off: usize) -> Option<u32> {
    data.get(off..off + 4)
        .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
}

fn le_u32(data: &[u8], off: usize) -> Option<u32> {
    data.get(off..off + 4)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
}

fn le_u16(data: &[u8], off: usize) -> Option<u16> {
    data.get(off..off + 2)
        .map(|b| u16::from_le_bytes([b[0], b[1]]))
}

fn le_u24(data: &[u8], off: usize) -> Option<u32> {
    data.get(off..off + 3)
        .map(|b| u32::from_le_bytes([b[0], b[1], b[2], 0]))
}

fn read_exact_or<R: Read>(r: &mut R, mut buf: &mut [u8], msg: &'static str) -> Result<(), MediaError> {
    while !buf.is_empty() {
        match r.read(buf) {
            Ok(0) => return Err(err(msg)),
            Ok(n) => {
                let tmp = buf;
                buf = &mut tmp[n..];
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(err(msg)),
        }
    }
    Ok(())
}

fn read_one<R: Read>(r: &mut R, eof_msg: &'static str) -> Result<Option<u8>, MediaError> {
    let mut b = [0u8; 1];
    loop {
        match r.read(&mut b) {
            Ok(0) => return Ok(None),
            Ok(_) => return Ok(Some(b[0])),
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(err(eof_msg)),
        }
    }
}

fn skip_exact<R: Read>(
    r: &mut R,
    mut remaining: u64,
    msg: &'static str,
    buf: &mut [u8],
) -> Result<(), MediaError> {
    while remaining > 0 {
        let take = remaining.min(buf.len() as u64) as usize;
        read_exact_or(r, &mut buf[..take], msg)?;
        remaining -= take as u64;
    }
    Ok(())
}

const CRC32_TABLE: [u32; 256] = make_crc32_table();

const fn make_crc32_table() -> [u32; 256] {
    let mut table = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut c = i as u32;
        let mut k = 0;
        while k < 8 {
            c = if c & 1 != 0 {
                0xEDB8_8320 ^ (c >> 1)
            } else {
                c >> 1
            };
            k += 1;
        }
        table[i] = c;
        i += 1;
    }
    table
}

fn crc32_update(state: u32, bytes: &[u8]) -> u32 {
    let mut c = state;
    for &b in bytes {
        c = (c >> 8) ^ CRC32_TABLE[((c ^ b as u32) & 0xFF) as usize];
    }
    c
}

#[cfg(test)]
fn crc32(bytes: &[u8]) -> u32 {
    !crc32_update(0xFFFF_FFFF, bytes)
}

/// Structural PNG validation over a bounded-memory reader: chunk framing,
/// mandatory IHDR/IDAT/IEND, dimensions and streaming CRC32 verification.
fn inspect_png_reader<R: Read>(mut r: R) -> Result<ImageInfo, MediaError> {
    let mut sig = [0u8; 8];
    read_exact_or(&mut r, &mut sig, "PNG file is truncated")?;
    if sig != [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A] {
        return Err(err("PNG header is corrupt"));
    }
    let mut buf = vec![0u8; IO_BUF];
    let mut width = 0u32;
    let mut height = 0u32;
    let mut saw_ihdr = false;
    let mut saw_idat = false;
    let mut chunk_index = 0u64;
    loop {
        let mut hdr = [0u8; 8];
        read_exact_or(
            &mut r,
            &mut hdr,
            if chunk_index == 0 {
                "PNG file is truncated"
            } else {
                "PNG file is incomplete or corrupt"
            },
        )?;
        let len = be_u32(&hdr, 0).ok_or_else(|| err("PNG chunk header is corrupt"))? as u64;
        let ctype = [hdr[4], hdr[5], hdr[6], hdr[7]];
        let is_ihdr = &ctype == b"IHDR";
        if is_ihdr && (saw_ihdr || chunk_index != 0 || len != 13) {
            return Err(err("PNG has an invalid IHDR chunk"));
        }
        let mut crc_state = crc32_update(0xFFFF_FFFF, &ctype);
        let mut ihdr = [0u8; 13];
        if is_ihdr {
            read_exact_or(&mut r, &mut ihdr, "PNG file is truncated")?;
            crc_state = crc32_update(crc_state, &ihdr);
        } else {
            let mut remaining = len;
            while remaining > 0 {
                let take = remaining.min(buf.len() as u64) as usize;
                read_exact_or(&mut r, &mut buf[..take], "PNG file is truncated")?;
                crc_state = crc32_update(crc_state, &buf[..take]);
                remaining -= take as u64;
            }
        }
        let actual = !crc_state;
        let mut crc_bytes = [0u8; 4];
        read_exact_or(&mut r, &mut crc_bytes, "PNG checksum is missing")?;
        let expected = be_u32(&crc_bytes, 0).ok_or_else(|| err("PNG checksum is missing"))?;
        if expected != actual {
            return Err(err("PNG checksum mismatch (corrupt image)"));
        }
        match &ctype {
            b"IHDR" => {
                width = be_u32(&ihdr, 0).ok_or_else(|| err("PNG IHDR is corrupt"))?;
                height = be_u32(&ihdr, 4).ok_or_else(|| err("PNG IHDR is corrupt"))?;
                let depth = ihdr[8];
                let color = ihdr[9];
                if width == 0 || height == 0 {
                    return Err(err("PNG dimensions are invalid"));
                }
                let depth_ok = matches!(depth, 1 | 2 | 4 | 8 | 16);
                let color_ok = matches!(color, 0 | 2 | 3 | 4 | 6);
                if !depth_ok || !color_ok {
                    return Err(err("PNG color format is not supported"));
                }
                saw_ihdr = true;
            }
            b"IDAT" => {
                if !saw_ihdr {
                    return Err(err("PNG data appears before its header"));
                }
                saw_idat = true;
            }
            b"acTL" | b"fcTL" | b"fdAT" => {
                // APNG animation metadata/limits are not supported for emoji;
                // treating it as a static PNG would bypass frame/duration limits.
                return Err(err("animated PNG emojis are not supported"));
            }
            b"IEND" => {
                if len != 0 || !saw_ihdr || !saw_idat {
                    return Err(err("PNG ending is invalid"));
                }
                break;
            }
            _ => {
                if !saw_ihdr {
                    return Err(err("PNG is missing its header"));
                }
            }
        }
        chunk_index += 1;
    }
    if !saw_ihdr || !saw_idat {
        return Err(err("PNG file is incomplete or corrupt"));
    }
    Ok(ImageInfo {
        kind: MediaKind::Png,
        width,
        height,
        animated: false,
        frames: 1,
        duration_ms: 0,
    })
}

/// Structural WebP validation over a bounded-memory reader: RIFF chunk framing
/// plus VP8 / VP8L / VP8X dimensions and bounded animation frame counting.
fn inspect_webp_reader<R: Read>(
    mut r: R,
    total_len: Option<u64>,
) -> Result<ImageInfo, MediaError> {
    let mut header = [0u8; 12];
    read_exact_or(&mut r, &mut header, "WebP file is truncated")?;
    if &header[..4] != b"RIFF" || &header[8..12] != b"WEBP" {
        return Err(err("WebP header is corrupt"));
    }
    let riff_size = le_u32(&header, 4).ok_or_else(|| err("WebP header is corrupt"))? as u64;
    let declared_end = riff_size
        .checked_add(8)
        .ok_or_else(|| err("WebP size overflows"))?;
    if riff_size < 4 || declared_end < 20 {
        return Err(err("WebP file is truncated"));
    }
    if let Some(actual) = total_len {
        if declared_end > actual {
            return Err(err("WebP file is truncated"));
        }
    }
    let mut pos = 12u64;
    let mut width = 0u32;
    let mut height = 0u32;
    let mut animated = false;
    let mut frames = 0u32;
    let mut duration_ms = 0u64;
    let mut saw_image = false;
    let mut saw_anmf = false;
    let mut skip_buf = vec![0u8; IO_BUF];
    while pos + 8 <= declared_end {
        let mut ch = [0u8; 8];
        read_exact_or(&mut r, &mut ch, "WebP file is truncated")?;
        let fourcc = [ch[0], ch[1], ch[2], ch[3]];
        let size = le_u32(&ch, 4).ok_or_else(|| err("WebP chunk header is corrupt"))? as u64;
        let start = pos + 8;
        let end = start
            .checked_add(size)
            .ok_or_else(|| err("WebP chunk length overflows"))?;
        let pad = size & 1;
        let next = end
            .checked_add(pad)
            .ok_or_else(|| err("WebP chunk length overflows"))?;
        if end > declared_end || next > declared_end {
            return Err(err("WebP file is truncated"));
        }
        let need = match &fourcc {
            b"VP8 " => 10usize,
            b"VP8L" => 5,
            b"VP8X" => 10,
            b"ANMF" => 16,
            _ => 0,
        };
        let take = (size as usize).min(need);
        let mut cap = [0u8; 16];
        if take > 0 {
            read_exact_or(&mut r, &mut cap[..take], "WebP file is truncated")?;
        }
        if size > take as u64 {
            skip_exact(
                &mut r,
                size - take as u64,
                "WebP file is truncated",
                &mut skip_buf,
            )?;
        }
        if pad == 1 {
            let mut pad_byte = [0u8; 1];
            read_exact_or(&mut r, &mut pad_byte, "WebP file is truncated")?;
        }
        let chunk = &cap[..take];
        match &fourcc {
            b"VP8 " => {
                if chunk.len() < 10 || chunk[3..6] != [0x9D, 0x01, 0x2A] {
                    return Err(err("WebP lossy frame header is corrupt"));
                }
                let w = (u16::from_le_bytes([chunk[6], chunk[7]]) & 0x3FFF) as u32;
                let h = (u16::from_le_bytes([chunk[8], chunk[9]]) & 0x3FFF) as u32;
                if w == 0 || h == 0 {
                    return Err(err("WebP dimensions are invalid"));
                }
                width = width.max(w);
                height = height.max(h);
                saw_image = true;
            }
            b"VP8L" => {
                if chunk.len() < 5 || chunk[0] != 0x2F {
                    return Err(err("WebP lossless frame header is corrupt"));
                }
                let bits = le_u32(chunk, 1).ok_or_else(|| err("WebP lossless header is corrupt"))?;
                let w = (bits & 0x3FFF) + 1;
                let h = ((bits >> 14) & 0x3FFF) + 1;
                width = width.max(w);
                height = height.max(h);
                saw_image = true;
            }
            b"VP8X" => {
                if chunk.len() < 10 {
                    return Err(err("WebP extended header is corrupt"));
                }
                let flags = chunk[0];
                let w = 1 + le_u24(chunk, 4).ok_or_else(|| err("WebP canvas is corrupt"))?;
                let h = 1 + le_u24(chunk, 7).ok_or_else(|| err("WebP canvas is corrupt"))?;
                if flags & 0x02 != 0 {
                    animated = true;
                }
                width = width.max(w);
                height = height.max(h);
            }
            b"ANIM" => {
                animated = true;
            }
            b"ANMF" => {
                if chunk.len() < 16 {
                    return Err(err("WebP animation frame is corrupt"));
                }
                frames = frames.saturating_add(1);
                // Frame rectangle: 24-bit X/Y offsets and width/height minus one.
                // The frame may extend beyond the VP8X canvas; include its extent
                // in the dimension/pixel budget so oversized frames are rejected.
                let fx = le_u24(chunk, 0).ok_or_else(|| err("WebP frame is corrupt"))?;
                let fy = le_u24(chunk, 3).ok_or_else(|| err("WebP frame is corrupt"))?;
                let fw = 1 + le_u24(chunk, 6).ok_or_else(|| err("WebP frame is corrupt"))?;
                let fh = 1 + le_u24(chunk, 9).ok_or_else(|| err("WebP frame is corrupt"))?;
                width = width.max(fx.saturating_add(fw));
                height = height.max(fy.saturating_add(fh));
                // 24-bit little-endian frame duration in milliseconds.
                let dur = le_u24(chunk, 12).ok_or_else(|| err("WebP frame is corrupt"))? as u64;
                duration_ms = duration_ms.saturating_add(dur);
                saw_anmf = true;
                animated = true;
            }
            _ => {}
        }
        pos = next;
    }
    if !saw_image && !saw_anmf {
        return Err(err("WebP file contains no image data"));
    }
    if width == 0 || height == 0 {
        return Err(err("WebP dimensions are invalid"));
    }
    let frame_count = if frames == 0 { 1 } else { frames };
    if animated && !saw_anmf {
        // VP8X animation flag without actual animation frames is malformed.
        return Err(err("WebP animation is incomplete"));
    }
    Ok(ImageInfo {
        kind: MediaKind::WebP,
        width,
        height,
        animated,
        frames: frame_count,
        duration_ms,
    })
}

fn skip_gif_sub_blocks<R: Read>(
    r: &mut R,
    buf: &mut [u8],
) -> Result<(), MediaError> {
    loop {
        let len = read_one(r, "GIF sub-block is truncated")?
            .ok_or_else(|| err("GIF sub-block is truncated"))? as u64;
        if len == 0 {
            return Ok(());
        }
        skip_exact(r, len, "GIF sub-block is truncated", buf)?;
    }
}

/// Structural GIF validation over a bounded-memory reader. Parses global/local
/// color tables, extensions and every image descriptor/sub-block, enforces a
/// frame budget and requires a proper trailer so truncated or corrupted files
/// are rejected. No total byte ceiling is applied.
fn inspect_gif_reader<R: Read>(mut r: R, max_frames: u32) -> Result<ImageInfo, MediaError> {
    let mut header = [0u8; 6];
    read_exact_or(&mut r, &mut header, "file is not a valid GIF")?;
    if &header != b"GIF87a" && &header != b"GIF89a" {
        return Err(err("file is not a valid GIF"));
    }
    let mut lsd = [0u8; 7];
    read_exact_or(&mut r, &mut lsd, "GIF header is truncated")?;
    let mut width = le_u16(&lsd, 0).ok_or_else(|| err("GIF header is truncated"))? as u32;
    let mut height = le_u16(&lsd, 2).ok_or_else(|| err("GIF header is truncated"))? as u32;
    if width == 0 || height == 0 {
        return Err(err("GIF dimensions are invalid"));
    }
    let packed = lsd[4];
    let mut buf = vec![0u8; IO_BUF];
    if packed & 0x80 != 0 {
        let colors = 1usize << ((packed & 0x07) + 1);
        skip_exact(
            &mut r,
            3 * colors as u64,
            "GIF color table is truncated",
            &mut buf,
        )?;
    }
    let mut frames = 0u32;
    let mut duration_cs = 0u64;
    let mut pending_delay = 0u64;
    let mut saw_trailer = false;
    loop {
        let block = match read_one(&mut r, "GIF file is incomplete or corrupt")? {
            Some(b) => b,
            None => break,
        };
        match block {
            0x21 => {
                let label = read_one(&mut r, "GIF extension is truncated")?
                    .ok_or_else(|| err("GIF extension is truncated"))?;
                if label == 0xF9 {
                    let len = read_one(&mut r, "GIF graphic control is truncated")?
                        .ok_or_else(|| err("GIF graphic control is truncated"))?
                        as usize;
                    if len < 4 {
                        return Err(err("GIF graphic control block is corrupt"));
                    }
                    let mut gce = [0u8; 255];
                    read_exact_or(&mut r, &mut gce[..len], "GIF graphic control is truncated")?;
                    let delay = le_u16(&gce, 1).unwrap_or(0) as u64;
                    pending_delay = if delay == 0 { 10 } else { delay };
                    skip_gif_sub_blocks(&mut r, &mut buf)?;
                } else {
                    skip_gif_sub_blocks(&mut r, &mut buf)?;
                }
            }
            0x2C => {
                let mut desc = [0u8; 9];
                read_exact_or(&mut r, &mut desc, "GIF image descriptor is truncated")?;
                let left = le_u16(&desc, 0).unwrap_or(0) as u32;
                let top = le_u16(&desc, 2).unwrap_or(0) as u32;
                let fw = le_u16(&desc, 4).unwrap_or(0) as u32;
                let fh = le_u16(&desc, 6).unwrap_or(0) as u32;
                let fflags = desc[8];
                if fw == 0 || fh == 0 {
                    return Err(err("GIF frame dimensions are invalid"));
                }
                // Include the frame rectangle in the effective dimensions so a
                // tiny logical screen cannot hide oversized frames from limits.
                width = width.max(left.saturating_add(fw));
                height = height.max(top.saturating_add(fh));
                if fflags & 0x80 != 0 {
                    let colors = 1usize << ((fflags & 0x07) + 1);
                    skip_exact(
                        &mut r,
                        3 * colors as u64,
                        "GIF local color table is truncated",
                        &mut buf,
                    )?;
                }
                // LZW minimum code size, then the image data sub-blocks.
                if read_one(&mut r, "GIF image data is truncated")?.is_none() {
                    return Err(err("GIF image data is truncated"));
                }
                skip_gif_sub_blocks(&mut r, &mut buf)?;
                frames = frames.saturating_add(1);
                if frames > max_frames {
                    return Err(err("GIF contains too many frames"));
                }
                duration_cs = duration_cs.saturating_add(pending_delay);
                pending_delay = 0;
            }
            0x3B => {
                saw_trailer = true;
                break;
            }
            0x00 => {
                // Some encoders leave padding NUL bytes between blocks.
                continue;
            }
            _ => return Err(err("GIF contains an unknown block")),
        }
    }
    if !saw_trailer {
        return Err(err("GIF file is incomplete or corrupt"));
    }
    if frames == 0 {
        return Err(err("GIF contains no image frames"));
    }
    Ok(ImageInfo {
        kind: MediaKind::Gif,
        width,
        height,
        animated: frames > 1,
        frames,
        duration_ms: duration_cs.saturating_mul(10),
    })
}

fn enforce(info: ImageInfo, limits: &Limits, what: &str) -> Result<ImageInfo, MediaError> {
    if info.width == 0 || info.height == 0 {
        return Err(err(format!("{what} dimensions are invalid")));
    }
    if info.width > limits.max_dim || info.height > limits.max_dim {
        return Err(err(format!(
            "{what} dimensions exceed the maximum of {}x{} pixels",
            limits.max_dim, limits.max_dim
        )));
    }
    if info.frames > limits.max_frames {
        return Err(err(format!(
            "{what} contains too many frames (maximum {})",
            limits.max_frames
        )));
    }
    let pixels = (info.width as u64)
        .saturating_mul(info.height as u64)
        .saturating_mul(info.frames.max(1) as u64);
    if pixels > limits.max_pixels {
        return Err(err(format!(
            "{what} decoded pixel count is too large (maximum {})",
            limits.max_pixels
        )));
    }
    if info.duration_ms > limits.max_duration_ms {
        return Err(err(format!(
            "{what} animation is too long (maximum {} seconds)",
            limits.max_duration_ms / 1000
        )));
    }
    Ok(info)
}

fn validate_gif_reader<R: Read>(r: R) -> Result<ImageInfo, MediaError> {
    let limits = Limits::gif();
    let info = inspect_gif_reader(r, limits.max_frames)?;
    enforce(info, &limits, "GIF")
}

/// Strictly validate a standalone GIF from a stored file without buffering it.
pub fn validate_gif_file(path: &Path) -> Result<ImageInfo, MediaError> {
    let mut file = File::open(path).map_err(|_| err("could not read GIF file"))?;
    let mut head = [0u8; 6];
    read_exact_or(&mut file, &mut head, "file is not a valid GIF")?;
    if &head != b"GIF87a" && &head != b"GIF89a" {
        return Err(err("file is not a valid GIF"));
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| err("could not read GIF file"))?;
    validate_gif_reader(&mut file)
}

fn finish_emoji(kind: MediaKind, info: ImageInfo, limits: &Limits) -> Result<(ImageInfo, String), MediaError> {
    if info.frames > limits.max_frames && kind != MediaKind::Gif {
        return Err(err(format!(
            "emoji contains too many frames (maximum {})",
            limits.max_frames
        )));
    }
    if kind == MediaKind::WebP {
        let pixels = (info.width as u64)
            .saturating_mul(info.height as u64)
            .saturating_mul(info.frames.max(1) as u64);
        if info.width > limits.max_dim
            || info.height > limits.max_dim
            || info.frames > limits.max_frames
            || pixels > limits.max_pixels
            || info.duration_ms > limits.max_duration_ms
        {
            return Err(err(format!(
                "emoji image is too large (maximum {}x{} pixels, {} frames)",
                limits.max_dim, limits.max_dim, limits.max_frames
            )));
        }
    } else {
        enforce(info.clone(), limits, "emoji image")?;
    }
    Ok((info, kind.mime().to_string()))
}

fn validate_emoji_reader<R: Read>(
    mut r: R,
    head: &[u8],
    total_len: Option<u64>,
) -> Result<(ImageInfo, String), MediaError> {
    let kind = sniff_kind(head)
        .ok_or_else(|| err("unsupported emoji format: only PNG, WebP and GIF images are allowed"))?;
    let limits = Limits::emoji();
    let info = match kind {
        MediaKind::Png => inspect_png_reader(&mut r)?,
        MediaKind::Gif => inspect_gif_reader(&mut r, limits.max_frames)?,
        MediaKind::WebP => inspect_webp_reader(&mut r, total_len)?,
    };
    finish_emoji(kind, info, &limits)
}

/// Strictly validate an emoji image from a stored file without buffering it.
/// Only PNG, WebP and GIF are accepted; SVG and every other format is refused.
pub fn validate_emoji_file(path: &Path) -> Result<(ImageInfo, String), MediaError> {
    let mut file = File::open(path).map_err(|_| err("could not read emoji file"))?;
    let total_len = file
        .metadata()
        .map_err(|_| err("could not read emoji file"))?
        .len();
    if total_len == 0 {
        return Err(err("emoji file is empty"));
    }
    let mut head = [0u8; 12];
    let mut filled = 0usize;
    while filled < head.len() {
        match file.read(&mut head[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return Err(err("could not read emoji file")),
        }
    }
    let kind_probe = head[..filled].to_vec();
    if sniff_kind(&kind_probe).is_none() {
        return Err(err(
            "unsupported emoji format: only PNG, WebP and GIF images are allowed",
        ));
    }
    file.seek(SeekFrom::Start(0))
        .map_err(|_| err("could not read emoji file"))?;
    validate_emoji_reader(&mut file, &kind_probe, Some(total_len))
}

/// Strictly validate a standalone GIF held in memory (used by tests and small
/// callers). File-based uploads use `validate_gif_file` instead.
pub fn validate_gif(data: &[u8]) -> Result<ImageInfo, MediaError> {
    if data.len() < 6 || sniff_kind(data) != Some(MediaKind::Gif) {
        return Err(err("file is not a valid GIF"));
    }
    validate_gif_reader(Cursor::new(data))
}

/// Strictly validate an image uploaded as a custom server emoji from bytes
/// (used by tests and small callers). File-based uploads use `validate_emoji_file`.
pub fn validate_emoji(data: &[u8]) -> Result<(ImageInfo, String), MediaError> {
    if data.is_empty() {
        return Err(err("emoji file is empty"));
    }
    let head = &data[..data.len().min(12)];
    validate_emoji_reader(Cursor::new(data), head, Some(data.len() as u64))
}

/// Validate GIF bytes read from a general upload. Returns `Ok(None)` when the
/// bytes are not a GIF and do not claim to be one.
pub fn validate_gif_bytes(data: &[u8], claims_gif: bool) -> Result<Option<ImageInfo>, MediaError> {
    let is_gif = sniff_kind(data) == Some(MediaKind::Gif);
    if !is_gif {
        if claims_gif {
            return Err(err("file is not a valid GIF"));
        }
        return Ok(None);
    }
    Ok(Some(validate_gif(data)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Minimal 1x1 GIF89a with a single frame and trailer.
    pub fn tiny_gif() -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(b"GIF89a");
        v.extend_from_slice(&[1, 0, 1, 0, 0x80, 0, 0]);
        v.extend_from_slice(&[0, 0, 0, 255, 255, 255]);
        v.extend_from_slice(&[0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0]);
        v.push(0x3B);
        v
    }

    fn tiny_gif_frames(frames: u16, delay: u16, width: u16, height: u16) -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(b"GIF89a");
        v.extend_from_slice(&width.to_le_bytes());
        v.extend_from_slice(&height.to_le_bytes());
        v.push(0x80);
        v.extend_from_slice(&[0, 0]);
        v.extend_from_slice(&[0, 0, 0, 255, 255, 255]);
        for _ in 0..frames {
            // Graphic control extension with delay.
            v.extend_from_slice(&[0x21, 0xF9, 4, 0]);
            v.extend_from_slice(&delay.to_le_bytes());
            v.extend_from_slice(&[0, 0]);
            v.extend_from_slice(&[0x2C, 0, 0, 0, 0]);
            v.extend_from_slice(&width.to_le_bytes());
            v.extend_from_slice(&height.to_le_bytes());
            v.extend_from_slice(&[0, 2, 2, 0x44, 0x01, 0]);
        }
        v.push(0x3B);
        v
    }

    #[test]
    fn accepts_simple_gif_and_animation_metadata() {
        let info = validate_gif(&tiny_gif()).unwrap();
        assert_eq!((info.width, info.height), (1, 1));
        assert!(!info.animated);
        assert_eq!(info.frames, 1);

        let anim = tiny_gif_frames(3, 20, 4, 4);
        let info = validate_gif(&anim).unwrap();
        assert_eq!(info.frames, 3);
        assert!(info.animated);
        assert_eq!(info.duration_ms, 600);
    }

    #[test]
    fn accepts_large_gif_payload_without_byte_ceiling() {
        // A valid 1x1 GIF padded with legal NUL blocks well beyond the old 15 MB cap.
        let mut gif = Vec::with_capacity(16 * 1024 * 1024);
        gif.extend_from_slice(b"GIF89a");
        gif.extend_from_slice(&[1, 0, 1, 0, 0x80, 0, 0]);
        gif.extend_from_slice(&[0, 0, 0, 255, 255, 255]);
        gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0]);
        // Padding NUL bytes are accepted between GIF blocks.
        gif.resize(16 * 1024 * 1024 + 3, 0x00);
        gif.push(0x3B);
        let info = validate_gif(&gif).unwrap();
        assert_eq!(info.frames, 1);
    }

    #[test]
    fn rejects_corrupt_and_truncated_gif() {
        let mut gif = tiny_gif();
        gif.pop(); // remove trailer
        assert!(validate_gif(&gif).is_err());
        assert!(validate_gif(b"<svg onload=alert(1)>").is_err());
        let mut bad = tiny_gif();
        let n = bad.len();
        bad[n - 1] = 0x99; // corrupt block byte before trailer
        assert!(validate_gif(&bad).is_err());
    }

    #[test]
    fn rejects_oversized_dimensions_frames_and_duration() {
        assert!(validate_gif(&tiny_gif_frames(1, 1, 2000, 10)).is_err());
        assert!(validate_gif(&tiny_gif_frames(601, 1, 1, 1)).is_err());
        assert!(validate_gif(&tiny_gif_frames(2, 4000, 1, 1)).is_err());
        // Pixel bomb: 1000x1000 * 50 frames = 50M pixels.
        assert!(validate_gif(&tiny_gif_frames(50, 1, 1000, 1000)).is_err());
    }

    #[test]
    fn gif_claiming_other_data_is_rejected_only_when_it_claims_gif() {
        assert!(validate_gif_bytes(b"hello", false).unwrap().is_none());
        assert!(validate_gif_bytes(b"hello", true).is_err());
        assert!(validate_gif_bytes(&tiny_gif(), false).unwrap().is_some());
    }

    #[test]
    fn emoji_validation_accepts_valid_png_and_rejects_svg() {
        // Minimal valid 1x1 PNG with correct CRCs.
        fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(payload);
            let mut crc_in = Vec::from(&kind[..]);
            crc_in.extend_from_slice(payload);
            out.extend_from_slice(&crc32(&crc_in).to_be_bytes());
            out
        }
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
        png.extend(chunk(b"IHDR", &ihdr));
        // zlib stream for one black pixel (filter byte + RGB), not decoded here.
        png.extend(chunk(b"IDAT", &[0x78, 0x9C, 0x63, 0x60, 0x60, 0x60, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01]));
        png.extend(chunk(b"IEND", &[]));
        let (info, mime) = validate_emoji(&png).unwrap();
        assert_eq!(info.kind, MediaKind::Png);
        assert_eq!(mime, "image/png");
        assert_eq!((info.width, info.height), (1, 1));

        // Corrupted CRC is rejected.
        let mut corrupt = png.clone();
        corrupt[30] ^= 0xFF;
        assert!(validate_emoji(&corrupt).is_err());

        assert!(validate_emoji(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>").is_err());
        assert!(validate_emoji(&tiny_gif_frames(121, 1, 2, 2)).is_err());
    }

    #[test]
    fn emoji_validation_accepts_large_png_without_byte_ceiling() {
        fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(payload);
            let mut crc_in = Vec::from(&kind[..]);
            crc_in.extend_from_slice(payload);
            out.extend_from_slice(&crc32(&crc_in).to_be_bytes());
            out
        }
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
        png.extend(chunk(b"IHDR", &ihdr));
        // Unknown ancillary chunks are CRC-checked and allow large payloads.
        let payload = vec![0xABu8; 600 * 1024];
        png.extend(chunk(b"tEXt", &payload));
        png.extend(chunk(b"IDAT", &[0x78, 0x9C, 0x63, 0x60, 0x60, 0x60, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01]));
        png.extend(chunk(b"IEND", &[]));
        let (info, mime) = validate_emoji(&png).unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!((info.width, info.height), (1, 1));
    }

    #[test]
    fn webp_dimensions_and_animation_are_inspected() {
        let mut webp = Vec::new();
        webp.extend_from_slice(b"RIFF");
        webp.extend_from_slice(&0u32.to_le_bytes());
        webp.extend_from_slice(b"WEBP");
        // VP8X chunk: flags=0 (static), canvas 2x3.
        webp.extend_from_slice(b"VP8X");
        webp.extend_from_slice(&10u32.to_le_bytes());
        let mut vp8x = vec![0u8; 10];
        vp8x[4..7].copy_from_slice(&[1, 0, 0]);
        vp8x[7..10].copy_from_slice(&[2, 0, 0]);
        webp.extend_from_slice(&vp8x);
        // VP8L 2x3: signature byte then 14-bit (width-1) and 14-bit (height-1).
        webp.extend_from_slice(b"VP8L");
        webp.extend_from_slice(&8u32.to_le_bytes());
        webp.push(0x2F);
        let bits: u32 = (2u32 - 1) | ((3u32 - 1) << 14);
        webp.extend_from_slice(&bits.to_le_bytes());
        webp.extend_from_slice(&[0, 0, 0]);
        let riff = (webp.len() - 8) as u32;
        webp[4..8].copy_from_slice(&riff.to_le_bytes());
        let (info, mime) = validate_emoji(&webp).unwrap();
        assert_eq!(mime, "image/webp");
        assert_eq!((info.width, info.height), (2, 3));
        assert!(!info.animated);
    }

    #[test]
    fn rejects_gif_frame_larger_than_logical_screen() {
        // 1x1 logical screen hiding a 65535x65535 frame descriptor.
        let mut gif = Vec::new();
        gif.extend_from_slice(b"GIF89a");
        gif.extend_from_slice(&[1, 0, 1, 0, 0x80, 0, 0]);
        gif.extend_from_slice(&[0, 0, 0, 255, 255, 255]);
        gif.extend_from_slice(&[0x2C, 0, 0, 0, 0, 0xFF, 0xFF, 0xFF, 0xFF, 0]);
        gif.extend_from_slice(&[2, 2, 0x44, 0x01, 0]);
        gif.push(0x3B);
        assert!(validate_gif(&gif).is_err());
        assert!(validate_emoji(&gif).is_err());
    }

    #[test]
    fn rejects_apng_emoji_metadata() {
        fn chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(payload);
            let mut crc_in = Vec::from(&kind[..]);
            crc_in.extend_from_slice(payload);
            out.extend_from_slice(&crc32(&crc_in).to_be_bytes());
            out
        }
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let mut ihdr = Vec::new();
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&1u32.to_be_bytes());
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
        png.extend(chunk(b"IHDR", &ihdr));
        // acTL: two frames, zero plays.
        png.extend(chunk(b"acTL", &[2, 0, 0, 0, 0, 0, 0, 0]));
        png.extend(chunk(
            b"IDAT",
            &[0x78, 0x9C, 0x63, 0x60, 0x60, 0x60, 0x00, 0x00, 0x00, 0x04, 0x00, 0x01],
        ));
        png.extend(chunk(b"IEND", &[]));
        assert!(validate_emoji(&png).is_err());
    }

    #[test]
    fn rejects_webp_frame_outside_canvas() {
        fn animated_webp(frame_w_minus_1: u32, frame_h_minus_1: u32) -> Vec<u8> {
            let mut webp = Vec::new();
            webp.extend_from_slice(b"RIFF");
            webp.extend_from_slice(&0u32.to_le_bytes());
            webp.extend_from_slice(b"WEBP");
            // VP8X: animation flag, 1x1 canvas.
            webp.extend_from_slice(b"VP8X");
            webp.extend_from_slice(&10u32.to_le_bytes());
            let mut vp8x = vec![0u8; 10];
            vp8x[0] = 0x02;
            webp.extend_from_slice(&vp8x);
            webp.extend_from_slice(b"ANIM");
            webp.extend_from_slice(&6u32.to_le_bytes());
            webp.extend_from_slice(&[0u8; 6]);
            // ANMF frame rectangle with the requested size and 10 ms duration.
            webp.extend_from_slice(b"ANMF");
            webp.extend_from_slice(&16u32.to_le_bytes());
            let mut anmf = vec![0u8; 16];
            anmf[6..9].copy_from_slice(&frame_w_minus_1.to_le_bytes()[..3]);
            anmf[9..12].copy_from_slice(&frame_h_minus_1.to_le_bytes()[..3]);
            anmf[12] = 10;
            webp.extend_from_slice(&anmf);
            let riff = (webp.len() - 8) as u32;
            webp[4..8].copy_from_slice(&riff.to_le_bytes());
            webp
        }
        // Oversized frame hidden behind a 1x1 canvas.
        assert!(validate_emoji(&animated_webp(299, 299)).is_err());
        // Small in-bounds animation still validates as animated.
        let (info, mime) = validate_emoji(&animated_webp(1, 1)).unwrap();
        assert_eq!(mime, "image/webp");
        assert!(info.animated);
        assert_eq!((info.width, info.height), (2, 2));
    }
}
