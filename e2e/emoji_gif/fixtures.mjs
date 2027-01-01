// Synthetic image fixtures + local mock GIF provider for the Emoji & GIF E2E.
//
// Every image is generated in-memory here (PNG via zlib, GIF via a minimal but
// structurally valid GIF89a/LZW stream). No copyrighted media and no external
// network requests are involved.
import http from "node:http";
import zlib from "node:zlib";

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let k = 0; k < 8; k++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

/** Valid 8-bit RGB PNG filled with `rgb` ([r,g,b]). */
export function makePng({ width = 64, height = 64, rgb = [220, 48, 80] } = {}) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 3;
      raw[p] = Math.max(0, Math.min(255, rgb[0] + ((x + y) % 2 ? 16 : 0)));
      raw[p + 1] = Math.max(0, Math.min(255, rgb[1] + ((x * 2 + y) % 3 ? 8 : 0)));
      raw[p + 2] = Math.max(0, Math.min(255, rgb[2]));
    }
  }
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function packLzwCodes(indices) {
  // Minimal-code-size 2, clear=4, end=5, code width fixed at 3 bits.
  // Emitting clear + literal for every pixel is a valid uncompressed LZW
  // stream; decoders reset the dictionary on every clear code.
  const codes = [];
  for (const px of indices) {
    codes.push(4, px & 3);
  }
  codes.push(5);
  const bytes = [];
  let bitBuf = 0;
  let bitCount = 0;
  for (const code of codes) {
    bitBuf |= (code & 7) << bitCount;
    bitCount += 3;
    while (bitCount >= 8) {
      bytes.push(bitBuf & 0xff);
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  }
  if (bitCount > 0) bytes.push(bitBuf & 0xff);
  return Buffer.from(bytes);
}

function subBlocks(data) {
  const parts = [];
  for (let i = 0; i < data.length; i += 255) {
    const chunk = data.subarray(i, Math.min(data.length, i + 255));
    parts.push(Buffer.from([chunk.length]), chunk);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

/**
 * Valid GIF89a with a 4-colour global table, optional Netscape loop block,
 * optional comment extension padding (`commentBytes`, used to build >1.5 MB
 * GIFs without allocating huge pixel rasters), and `frames` animated frames.
 */
export function makeGif({
  width = 96,
  height = 72,
  frames = 2,
  colors = [
    [235, 64, 52],
    [250, 190, 60],
    [64, 160, 235],
    [56, 196, 122],
  ],
  delayCs = 8,
  loop = 0,
  commentBytes = 0,
} = {}) {
  const parts = [];
  parts.push(Buffer.from("GIF89a", "ascii"));
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = 0x91; // GCT present, 4 colours (size field = 1)
  lsd[5] = 0; // background colour index
  lsd[6] = 0; // pixel aspect ratio
  parts.push(lsd);
  const gct = Buffer.alloc(12);
  for (let i = 0; i < 4; i++) {
    gct[i * 3] = colors[i][0];
    gct[i * 3 + 1] = colors[i][1];
    gct[i * 3 + 2] = colors[i][2];
  }
  parts.push(gct);
  // Netscape looping extension.
  parts.push(
    Buffer.from([
      0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30, 0x03, 0x01,
      loop & 0xff, (loop >> 8) & 0xff, 0x00,
    ])
  );
  if (commentBytes > 0) {
    // Comment extension (0x21 0xFE) carrying padding bytes in 255-byte
    // sub-blocks. Validators skip it; browsers ignore it.
    parts.push(Buffer.from([0x21, 0xfe]));
    let remaining = commentBytes;
    const block = Buffer.alloc(255, 0x20);
    while (remaining > 0) {
      const n = Math.min(255, remaining);
      parts.push(Buffer.from([n]));
      parts.push(n === 255 ? block : block.subarray(0, n));
      remaining -= n;
    }
    parts.push(Buffer.from([0]));
  }
  const pixels = width * height;
  for (let f = 0; f < frames; f++) {
    // Graphic control extension: disposal=1, delay in centiseconds.
    const gce = Buffer.from([
      0x21, 0xf9, 0x04, 0x04, delayCs & 0xff, (delayCs >> 8) & 0xff, 0x00, 0x00,
    ]);
    parts.push(gce);
    const desc = Buffer.alloc(10);
    desc[0] = 0x2c;
    desc.writeUInt16LE(0, 1);
    desc.writeUInt16LE(0, 3);
    desc.writeUInt16LE(width, 5);
    desc.writeUInt16LE(height, 7);
    desc[9] = 0x00;
    parts.push(desc);
    parts.push(Buffer.from([0x02])); // LZW minimum code size = 2
    const indices = new Uint8Array(pixels);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        // Moving diagonal bands so each frame is visually distinct.
        const band = Math.floor((x + y + f * 7) / Math.max(4, Math.floor(width / 4))) % 4;
        indices[y * width + x] = band;
      }
    }
    parts.push(subBlocks(packLzwCodes(indices)));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

/** A tiny SVG document (must be rejected by the emoji validator). */
export function makeSvg() {
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><script>alert(1)</script><rect width="32" height="32" fill="red"/></svg>',
    "utf8"
  );
}

function giphyItem(id, title, url, width, height) {
  return {
    id,
    title,
    images: {
      fixed_width: { url, width: String(width), height: String(height) },
      original: { url, width: String(width), height: String(height) },
    },
  };
}

function redactQuery(url) {
  const out = new URLSearchParams();
  for (const [k, v] of url.searchParams.entries()) {
    if (/^(api_key|key)$/i.test(k)) out.append(k, "[redacted]");
    else out.append(k, v);
  }
  return out.toString();
}

/**
 * Local Giphy-shaped mock provider. Media and API are served from the same
 * loopback origin so the server's test-only base override accepts them.
 */
export async function startMockGifProvider() {
  const media = new Map();
  const gifs = new Map();
  const log = [];

  const addMedia = (name, buf) => media.set(name, buf);
  addMedia("trend1.gif", makeGif({ width: 96, height: 72, frames: 2, colors: [[230, 60, 70], [250, 200, 70], [70, 170, 230], [60, 190, 120]] }));
  addMedia("trend2.gif", makeGif({ width: 96, height: 72, frames: 2, colors: [[70, 110, 230], [120, 210, 250], [240, 120, 180], [160, 240, 130]] }));
  addMedia("big1.gif", makeGif({ width: 90, height: 90, frames: 3, colors: [[160, 70, 220], [250, 160, 40], [40, 200, 200], [220, 80, 110]] }));
  addMedia("search1.gif", makeGif({ width: 84, height: 64, frames: 2, colors: [[240, 130, 50], [255, 215, 90], [120, 190, 240], [90, 210, 150]] }));
  addMedia("search2.gif", makeGif({ width: 84, height: 64, frames: 2, colors: [[50, 180, 170], [180, 240, 120], [240, 100, 150], [150, 120, 240]] }));
  addMedia("drop.gif", makeGif({ width: 60, height: 60, frames: 2, colors: [[20, 120, 220], [230, 240, 90], [230, 80, 140], [120, 220, 160]] }));

  let origin = "";
  const gifEntry = (id, file, title, width, height) => ({
    id,
    title,
    file,
    width,
    height,
  });
  gifs.set("good1", gifEntry("good1", "trend1.gif", "Synthetic Sparkle", 160, 120));
  gifs.set("good2", gifEntry("good2", "trend2.gif", "Synthetic Waves", 200, 150));
  gifs.set("big1", gifEntry("big1", "big1.gif", "Synthetic Big", 900, 900));
  gifs.set("search1", gifEntry("search1", "search1.gif", "Search Sparkle", 140, 100));
  gifs.set("search2", gifEntry("search2", "search2.gif", "Search Shine", 150, 110));

  const trendingItems = () => [
    giphyItem("good1", "Synthetic Sparkle", `${origin}/media/trend1.gif`, 160, 120),
    giphyItem("good2", "Synthetic Waves", `${origin}/media/trend2.gif`, 200, 150),
    giphyItem("big1", "Synthetic Big", `${origin}/media/big1.gif`, 900, 900),
    // The following entries must be filtered out by the server allowlist.
    giphyItem("evilhost", "Evil Host", "https://evil.example/x.gif", 100, 100),
    giphyItem("bad id", "Bad Id", `${origin}/media/trend1.gif`, 100, 100),
    giphyItem("nodims", "No Dims", `${origin}/media/trend2.gif`, 0, 0),
    giphyItem("wrongport", "Wrong Port", "http://127.0.0.1:1/x.gif", 100, 100),
  ];

  const searchItems = () => [
    giphyItem("search1", "Search Sparkle", `${origin}/media/search1.gif`, 140, 100),
    giphyItem("search2", "Search Shine", `${origin}/media/search2.gif`, 150, 110),
  ];

  const sendJson = (res, status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", origin || "http://127.0.0.1");
    const entry = {
      method: req.method,
      path: url.pathname,
      queryRedacted: redactQuery(url),
      q: url.searchParams.get("q") ?? "",
      hasApiKey: Boolean(url.searchParams.get("api_key") || url.searchParams.get("key")),
      userAgent: String(req.headers["user-agent"] ?? ""),
    };
    log.push(entry);

    if (url.pathname.startsWith("/media/")) {
      const name = url.pathname.slice("/media/".length);
      const buf = media.get(name);
      if (!buf) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      res.writeHead(200, { "content-type": "image/gif", "content-length": buf.length });
      res.end(buf);
      return;
    }

    if (url.pathname === "/trending") {
      sendJson(res, 200, { data: trendingItems() });
      return;
    }

    if (url.pathname === "/search") {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      if (q === "empty") {
        sendJson(res, 200, { data: [] });
      } else if (q === "invalid") {
        sendJson(res, 200, { data: "not-an-array" });
      } else if (q === "ratelimit") {
        sendJson(res, 429, { message: "rate limited" });
      } else if (q === "unavailable") {
        sendJson(res, 500, { message: "upstream unavailable" });
      } else {
        sendJson(res, 200, { data: searchItems() });
      }
      return;
    }

    if (url.pathname.startsWith("/gifs/")) {
      const id = decodeURIComponent(url.pathname.slice("/gifs/".length));
      const g = gifs.get(id);
      if (!g) {
        sendJson(res, 404, { message: "not found" });
        return;
      }
      sendJson(res, 200, {
        data: {
          id: g.id,
          title: g.title,
          images: {
            original: {
              url: `${origin}/media/${g.file}`,
              width: String(g.width),
              height: String(g.height),
            },
          },
        },
      });
      return;
    }

    sendJson(res, 404, { message: "not found" });
  });

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  origin = `http://127.0.0.1:${port}`;

  return {
    port,
    url: origin,
    log,
    countPath(pathname) {
      return log.filter((e) => e.path === pathname).length;
    },
    countPrefix(prefix) {
      return log.filter((e) => e.path.startsWith(prefix)).length;
    },
    close() {
      return new Promise((r) => server.close(() => r()));
    },
  };
}
