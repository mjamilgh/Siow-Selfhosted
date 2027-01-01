#!/usr/bin/env node
// Unit checks for the shared download pipeline and API retry metadata:
//   - errorFromResponse / ApiError retry info (Retry-After + JSON fields)
//   - ApiClient requests surface retry metadata to the UI
//   - safeDownloadFilename preserves Unicode while blocking traversal
//   - createDownloader native Save As streaming path (chunking, progress,
//     dedupe, cancel, zero-byte, fallback body reader, abort/cleanup, retry)
//   - browser Blob fallback preserves exact bytes and original filename
//   - describeDownloadError maps auth/authz/missing/network/disk failures
//
// Usage: node e2e/download.unit.mjs
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    failed += 1;
    process.exitCode = 1;
    console.error(`  FAIL  ${name}: ${e?.stack ?? e}`);
  }
}

function equal(actual, expected, label = "value") {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function ok(cond, message) {
  if (!cond) throw new Error(message);
}

function deepEqual(actual, expected, label = "value") {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label}: expected ${b}, got ${a}`);
}

// Bundle api.ts and download.ts from one entry so they share a single copy of
// the ApiError / NetworkError classes (instanceof works across both).
const bundle = await build({
  stdin: {
    contents:
      'export * as api from "./src/lib/api.ts";\nexport * as dl from "./src/lib/download.ts";\n',
    resolveDir: ROOT,
    sourcefile: "download-unit-entry.ts",
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "neutral",
  write: false,
  logLevel: "silent",
  define: { __SIOW_EDITION__: '"host"' },
});
const bundled = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text, "utf8").toString("base64")}`
);
const api = bundled.api;
const dl = bundled.dl;

// ---------------------------------------------------------------- helpers

const IPC_CHUNK = 512 * 1024;

function bytesPattern(len, seed = 1) {
  const out = new Uint8Array(len);
  let s = seed >>> 0;
  for (let i = 0; i < len; i += 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out[i] = (s >>> 24) & 0xff;
  }
  return out;
}

function concatBytes(parts) {
  return Buffer.concat(parts.map((p) => Buffer.from(p)));
}

function streamResponse(chunks, opts = {}) {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new Uint8Array(c));
      if (opts.error) controller.error(new Error(opts.error));
      else controller.close();
    },
  });
  const headers = { ...(opts.headers ?? {}) };
  if (opts.contentLength !== false && headers["content-length"] === undefined) {
    headers["content-length"] = String(total);
  }
  return new Response(stream, { status: opts.status ?? 200, headers });
}

function makeAtt(overrides = {}) {
  const bytes = overrides.bytes ?? bytesPattern(700_000, 7);
  const att = {
    id: overrides.id ?? "att-1",
    filename: overrides.filename ?? "گزارش نهایی (۲) — نسخه نهایی.bin",
    mime: "application/octet-stream",
    size: overrides.size ?? bytes.byteLength,
    url: overrides.url ?? "/api/files/att-1",
  };
  return { att, bytes };
}

/**
 * Fake native bridge recording every IPC call and accumulating chunks in
 * memory, with optional fault injection.
 */
function makeNative(options = {}) {
  const calls = {
    picked: [],
    begin: [],
    write: [],
    finish: [],
    abort: [],
  };
  const transfers = new Map();
  let seq = 0;
  const pickTarget = options.pickTarget ?? ((name) => `C:\\Users\\Test\\Downloads\\${name}`);
  const native = {
    async pickDownloadPath(defaultFilename) {
      calls.picked.push(defaultFilename);
      if (options.pickError) throw new Error(options.pickError);
      return pickTarget(defaultFilename);
    },
    async downloadBegin(targetPath) {
      seq += 1;
      const id = `dl-${seq}`;
      calls.begin.push({ id, targetPath });
      transfers.set(id, { targetPath, chunks: [] });
      return { downloadId: id };
    },
    async downloadWrite(id, chunk) {
      calls.write.push({ id, size: chunk.byteLength });
      if (options.writeErrorAt !== undefined && calls.write.length === options.writeErrorAt) {
        throw new Error(options.writeError ?? "disk full");
      }
      assertBytes(chunk, "download_write chunk");
      transfers.get(id).chunks.push(Buffer.from(chunk));
      return { written: chunk.byteLength };
    },
    async downloadFinish(id) {
      calls.finish.push(id);
      if (options.finishError) throw new Error(options.finishError);
      const t = transfers.get(id);
      if (!t) throw new Error("unknown download id");
      const parts = t.targetPath.split(/[\\/]/);
      const filename = parts[parts.length - 1];
      const bytes = concatBytes(t.chunks);
      transfers.delete(id);
      return { path: t.targetPath, filename, bytes: bytes.byteLength };
    },
    async downloadAbort(id) {
      calls.abort.push(id);
      transfers.delete(id);
    },
  };
  return { native, calls, transfers };
}

function assertBytes(chunk, label) {
  ok(chunk instanceof Uint8Array, `${label}: expected Uint8Array, got ${Object.prototype.toString.call(chunk)}`);
}

function makeFakeT() {
  const calls = [];
  const t = (key, vars) => {
    calls.push({ key, vars });
    if (vars) return `${key}(${Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(",")})`;
    return key;
  };
  return { t, calls };
}

// ------------------------------------------------------------------- tests

console.log("Retry metadata (ApiError / errorFromResponse / ApiClient)");

await test("ApiError keeps backward-compatible 2-arg construction", () => {
  const e = new api.ApiError(429, "too many");
  equal(e.status, 429);
  equal(e.message, "too many");
  equal(e.name, "ApiError");
  equal(e.retryAfterSecs, undefined);
  equal(e.retryAt, undefined);
  equal(e instanceof Error, true);
});

await test("errorFromResponse parses JSON retry_after_secs + retry_at on 429", async () => {
  const res = new Response(
    JSON.stringify({
      error: "too many emoji changes. wait a moment and try again.",
      retry_after_secs: 42,
      retry_at: 1_900_000_000,
    }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "42" } }
  );
  const e = await api.errorFromResponse(res);
  ok(e instanceof api.ApiError, "should be ApiError");
  equal(e.status, 429);
  equal(e.message, "too many emoji changes. wait a moment and try again.");
  equal(e.retryAfterSecs, 42);
  equal(e.retryAt, 1_900_000_000);
});

await test("errorFromResponse falls back to the Retry-After header (seconds) on non-JSON 429", async () => {
  const before = Math.floor(Date.now() / 1000);
  const res = new Response("slow down", {
    status: 429,
    headers: { "content-type": "text/plain", "retry-after": "17" },
  });
  const e = await api.errorFromResponse(res);
  equal(e.status, 429);
  equal(e.retryAfterSecs, 17);
  ok(e.retryAt >= before + 17 && e.retryAt <= before + 19, `retryAt derived from header: ${e.retryAt}`);
});

await test("errorFromResponse parses an HTTP-date Retry-After header", async () => {
  const target = Math.ceil((Date.now() + 30_000) / 1000) * 1000;
  const res = new Response("", { status: 429, headers: { "retry-after": new Date(target).toUTCString() } });
  const e = await api.errorFromResponse(res);
  ok(e.retryAfterSecs >= 28 && e.retryAfterSecs <= 31, `HTTP-date retryAfterSecs: ${e.retryAfterSecs}`);
});

await test("errorFromResponse derives retryAfterSecs from JSON retry_at when no header/seconds", async () => {
  const now = Math.floor(Date.now() / 1000);
  const res = new Response(
    JSON.stringify({ error: "too many updates", retry_at: now + 25 }),
    { status: 429, headers: { "content-type": "application/json" } }
  );
  const e = await api.errorFromResponse(res);
  equal(e.retryAt, now + 25);
  ok(e.retryAfterSecs >= 24 && e.retryAfterSecs <= 26, `retryAfterSecs from retry_at: ${e.retryAfterSecs}`);
});

await test("errorFromResponse ignores malformed Retry-After values", async () => {
  const res = new Response(JSON.stringify({ error: "nope" }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "not-a-date" },
  });
  const e = await api.errorFromResponse(res);
  equal(e.retryAfterSecs, undefined);
  equal(e.retryAt, undefined);
});

await test("errorFromResponse keeps server messages for 401/404/500 and fallbacks", async () => {
  const e401 = await api.errorFromResponse(
    new Response(JSON.stringify({ error: "authentication required" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })
  );
  equal(e401.status, 401);
  equal(e401.message, "authentication required");

  const e404 = await api.errorFromResponse(
    new Response(JSON.stringify({ error: "file not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    })
  );
  equal(e404.status, 404);
  equal(e404.message, "file not found");

  const e413 = await api.errorFromResponse(new Response(null, { status: 413 }));
  equal(e413.message, "file is too large");

  const e502 = await api.errorFromResponse(
    new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } })
  );
  equal(e502.status, 502);
  equal(e502.message, "request failed with status 502");
});

await test("ApiClient emoji request surfaces status + retry info from a 429 response", async () => {
  const client = new api.ApiClient("http://127.0.0.1:8787", "tok");
  const origFetch = globalThis.fetch;
  const now = Math.floor(Date.now() / 1000);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init?.method });
    return new Response(
      JSON.stringify({
        error: "too many emoji changes. wait a moment and try again.",
        retry_after_secs: 12,
        retry_at: now + 12,
      }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "12" } }
    );
  };
  try {
    let caught = null;
    try {
      await client.deleteEmoji("emoji-1");
    } catch (e) {
      caught = e;
    }
    ok(caught instanceof api.ApiError, "deleteEmoji should reject with ApiError");
    equal(caught.status, 429);
    equal(caught.retryAfterSecs, 12);
    equal(caught.retryAt, now + 12);
    equal(calls.length, 1);
    equal(calls[0].method, "DELETE");
    ok(calls[0].url.endsWith("/api/emojis/emoji-1"), "request url");
  } finally {
    globalThis.fetch = origFetch;
  }
});

console.log("Filename sanitization for Save As");

await test("safeDownloadFilename preserves Persian/Unicode, spaces, parentheses, brackets and special chars", () => {
  const names = [
    "گزارش نهایی — نسخه ۲ (۱).txt",
    "Quarterly report (final) #1 & notes.txt",
    "R&D budget [final] (v2) + notes #1, 50% off = ok.txt",
    "پیام مستقیم (۱) — گزارش نهایی.bin",
    "README",
  ];
  for (const name of names) equal(dl.safeDownloadFilename(name), name, `preserve ${name}`);
});

await test("safeDownloadFilename neutralizes path separators and Windows-reserved chars", () => {
  const cases = [
    ["../../evil.txt", ".._.._evil.txt"],
    ["C:\\Windows\\system32\\cmd.exe", "C__Windows_system32_cmd.exe"],
    ['bad<name>:"|?*.bin', "bad_name______.bin"],
    ["line\nbreak\ttab.txt", "linebreaktab.txt"],
    ["trailing dots... ", "trailing dots"],
    ["   ", "file"],
    ["", "file"],
    [".", "file"],
    ["..", "file"],
  ];
  for (const [input, expected] of cases) {
    equal(dl.safeDownloadFilename(input), expected, `sanitize ${JSON.stringify(input)}`);
  }
  ok(!/[\\/:*?"<>|\u0000-\u001f]/.test(dl.safeDownloadFilename("a/b\\c:d*e?f\"g<h>i|j\u0001k.bin")), "no unsafe chars remain");
});

await test("safeDownloadFilename keeps the extension when truncating very long names", () => {
  const long = "ب".repeat(220) + ".txt";
  const safe = dl.safeDownloadFilename(long);
  ok(safe.length <= 180, `length <= 180 (${safe.length})`);
  ok(safe.endsWith(".txt"), "extension preserved");
});

console.log("Native downloader (Tauri Save As + chunked IPC)");

await test("native save streams chunks, reports progress, and returns saved path/filename/bytes", async () => {
  const { att, bytes } = makeAtt({ bytes: bytesPattern(700_000, 11), filename: "report (final).bin" });
  // 700_000 bytes from one upstream chunk crosses the 512 KiB IPC chunk limit.
  const { native, calls } = makeNative({ pickTarget: () => "C:\\Users\\Test\\Downloads\\report (final).bin" });
  const fetchCalls = [];
  const progress = [];
  const d = dl.createDownloader({
    fileUrlFor: (a) => `http://127.0.0.1:8787${a.url}?token=tok`,
    native,
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init });
      return streamResponse([bytes]);
    },
    browserSave: () => {
      throw new Error("browserSave must not be used in native mode");
    },
  });
  const result = await d.downloadAttachment(att, { onProgress: (p) => progress.push(p) });
  deepEqual(result, {
    status: "saved",
    path: "C:\\Users\\Test\\Downloads\\report (final).bin",
    filename: "report (final).bin",
    bytes: bytes.byteLength,
  });
  equal(calls.picked[0], "report (final).bin", "Save As default filename is the original attachment name");
  equal(calls.begin.length, 1);
  equal(calls.begin[0].targetPath, "C:\\Users\\Test\\Downloads\\report (final).bin");
  deepEqual(calls.write.map((w) => w.size), [IPC_CHUNK, bytes.byteLength - IPC_CHUNK], "IPC chunk sizes");
  equal(calls.finish.length, 1);
  equal(calls.abort.length, 0);
  equal(fetchCalls.length, 1);
  equal(fetchCalls[0].url, "http://127.0.0.1:8787/api/files/att-1?token=tok");
  equal(fetchCalls[0].init.cache, "no-store");
  equal(fetchCalls[0].init.credentials, "omit");
  equal(fetchCalls[0].init.redirect, "error");
  ok(progress.length >= 3, `progress events: ${progress.length}`);
  equal(progress[0].loaded, 0);
  equal(progress[0].total, bytes.byteLength);
  equal(progress[0].percent, 0);
  for (let i = 1; i < progress.length; i += 1) {
    ok(progress[i].loaded >= progress[i - 1].loaded, "progress must be monotonic");
    ok(progress[i].percent >= progress[i - 1].percent, "percent must be monotonic");
  }
  equal(progress[progress.length - 1].loaded, bytes.byteLength);
  equal(progress[progress.length - 1].percent, 100);
  equal(d.hasActive(att.id), false, "active map cleaned after success");
});

await test("native save splits multiple upstream chunks and writes exact bytes in order", async () => {
  const bytes = bytesPattern(1_200_000, 21);
  const parts = [bytes.subarray(0, 300_000), bytes.subarray(300_000, 900_000), bytes.subarray(900_000)];
  const { att } = makeAtt({ bytes });
  const { native, calls, transfers } = makeNative({ pickTarget: () => "C:\\tmp\\out.bin" });
  let stream = streamResponse(parts);
  const d = dl.createDownloader({
    fileUrlFor: (a) => `http://x${a.url}`,
    native,
    fetchImpl: async () => stream,
    browserSave: () => {},
  });
  const result = await d.downloadAttachment(att);
  equal(result.status, "saved");
  equal(result.bytes, bytes.byteLength);
  ok(calls.write.length >= 3, "multiple writes");
  ok(calls.write.every((w) => w.size <= IPC_CHUNK), "no IPC chunk exceeds 512 KiB");
  equal(transfers.size, 0, "transfer cleaned after finish");
});

await test("duplicate clicks share one in-flight native transfer", async () => {
  const { att, bytes } = makeAtt({ id: "dup-att", bytes: bytesPattern(4096, 2) });
  const { native, calls } = makeNative({ pickTarget: () => "C:\\tmp\\dup.bin" });
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const fetchCalls = [];
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/file",
    native,
    fetchImpl: async (url) => {
      fetchCalls.push(url);
      await gate;
      return streamResponse([bytes]);
    },
    browserSave: () => {},
  });
  const p1 = d.downloadAttachment(att);
  const p2 = d.downloadAttachment(att);
  equal(p1, p2, "second call returns the same promise");
  equal(d.hasActive("dup-att"), true);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  equal(r1.status, "saved");
  equal(r2.status, "saved");
  equal(fetchCalls.length, 1, "fetch only once");
  equal(calls.picked.length, 1, "only one Save As dialog");
  equal(calls.begin.length, 1, "only one transfer started");
  equal(calls.finish.length, 1);
  equal(d.hasActive("dup-att"), false);
});

await test("cancelled Save As dialog resolves cancelled without fetching or creating a file", async () => {
  const { att } = makeAtt();
  const { native, calls } = makeNative({ pickTarget: () => null });
  let fetched = false;
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/file",
    native,
    fetchImpl: async () => {
      fetched = true;
      return streamResponse([]);
    },
    browserSave: () => {},
  });
  const result = await d.downloadAttachment(att);
  deepEqual(result, { status: "cancelled" });
  equal(fetched, false);
  equal(calls.begin.length, 0);
  equal(calls.abort.length, 0);
  equal(d.hasActive(att.id), false);
});

await test("zero-byte attachment saves successfully", async () => {
  const { att } = makeAtt({ id: "zero", bytes: new Uint8Array(0), size: 0, filename: "empty.bin" });
  const { native, calls } = makeNative({ pickTarget: () => "C:\\tmp\\empty.bin" });
  const progress = [];
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/zero",
    native,
    fetchImpl: async () => streamResponse([]),
    browserSave: () => {},
  });
  const result = await d.downloadAttachment(att, { onProgress: (p) => progress.push(p) });
  deepEqual(result, { status: "saved", path: "C:\\tmp\\empty.bin", filename: "empty.bin", bytes: 0 });
  equal(calls.write.length, 0, "no writes for an empty file");
  equal(calls.finish.length, 1);
  equal(calls.abort.length, 0);
  equal(progress.length, 1);
  deepEqual(progress[0], { loaded: 0, total: null, percent: null });
});

await test("browser-style body without getReader falls back to arrayBuffer", async () => {
  const bytes = bytesPattern(600_000, 5);
  const { att } = makeAtt({ id: "nostream", bytes, size: bytes.byteLength });
  const { native, calls, transfers } = makeNative({ pickTarget: () => "C:\\tmp\\nostream.bin" });
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/nostream",
    native,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(bytes.byteLength) }),
      body: null,
      arrayBuffer: async () => bytes.buffer.slice(0),
    }),
    browserSave: () => {},
  });
  const result = await d.downloadAttachment(att);
  equal(result.status, "saved");
  equal(result.bytes, bytes.byteLength);
  equal(calls.write.length, 2, "arrayBuffer path also chunks IPC writes");
  ok(calls.write.every((w) => w.size <= IPC_CHUNK), "IPC chunks <= 512 KiB");
  equal(transfers.size, 0);
});

await test("network failure before transfer rejects with NetworkError and creates no temp file", async () => {
  const { att } = makeAtt({ id: "netfail" });
  const { native, calls } = makeNative({ pickTarget: () => "C:\\tmp\\x.bin" });
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/netfail",
    native,
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
    browserSave: () => {},
  });
  let err = null;
  try {
    await d.downloadAttachment(att);
  } catch (e) {
    err = e;
  }
  ok(err instanceof api.NetworkError, "expected NetworkError");
  equal(calls.begin.length, 0, "no transfer started");
  equal(calls.abort.length, 0);
  equal(d.hasActive("netfail"), false);
});

await test("HTTP errors (401/404/500) reject with parsed ApiError before creating a file", async () => {
  for (const [status, body, message] of [
    [401, { error: "authentication required" }, "authentication required"],
    [404, { error: "file not found" }, "file not found"],
    [404, { error: "file is no longer available on the server" }, "file is no longer available on the server"],
    [500, { error: "boom" }, "boom"],
  ]) {
    const { att } = makeAtt({ id: `http-${status}-${message.slice(0, 5)}` });
    const { native, calls } = makeNative({ pickTarget: () => "C:\\tmp\\x.bin" });
    const d = dl.createDownloader({
      fileUrlFor: () => "http://x/file",
      native,
      fetchImpl: async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        }),
      browserSave: () => {},
    });
    let err = null;
    try {
      await d.downloadAttachment(att);
    } catch (e) {
      err = e;
    }
    ok(err instanceof api.ApiError, `expected ApiError for ${status}`);
    equal(err.status, status);
    equal(err.message, message);
    equal(calls.begin.length, 0, "no temp transfer created for error responses");
    equal(calls.abort.length, 0);
    equal(d.hasActive(att.id), false);
  }
});

await test("interrupted response stream aborts the native transfer and allows a retry", async () => {
  const { att, bytes } = makeAtt({ id: "interrupted", bytes: bytesPattern(100_000, 9) });
  const { native, calls, transfers } = makeNative({ pickTarget: () => "C:\\tmp\\interrupted.bin" });
  let attempt = 0;
  const fetchCalls = [];
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/interrupted",
    native,
    fetchImpl: async () => {
      attempt += 1;
      fetchCalls.push(attempt);
      if (attempt === 1) {
        return streamResponse([bytes.subarray(0, 40_000), bytes.subarray(40_000, 80_000)], {
          error: "connection reset",
        });
      }
      return streamResponse([bytes]);
    },
    browserSave: () => {},
  });
  let err = null;
  try {
    await d.downloadAttachment(att);
  } catch (e) {
    err = e;
  }
  ok(err instanceof api.NetworkError, "expected NetworkError on interruption");
  equal(err.message, "download interrupted");
  equal(calls.begin.length, 1);
  equal(calls.abort.length, 1, "partial transfer must be aborted");
  equal(calls.abort[0], calls.begin[0].id);
  equal(calls.finish.length, 0, "partial response must never be finalized");
  equal(transfers.size, 0, "aborted transfer removed");
  equal(d.hasActive("interrupted"), false, "active map cleaned after failure");

  // Retry after the failure starts a fresh transfer and succeeds with exact bytes.
  const result = await d.downloadAttachment(att);
  equal(result.status, "saved");
  equal(result.bytes, bytes.byteLength);
  equal(fetchCalls.length, 2, "retry performs a new request");
  equal(calls.begin.length, 2);
  equal(calls.finish.length, 1);
  equal(calls.abort.length, 1, "no extra abort on success");
});

await test("download_write failure aborts and surfaces the storage error", async () => {
  const { att, bytes } = makeAtt({ id: "writefail", bytes: bytesPattern(900_000, 3) });
  const { native, calls, transfers } = makeNative({
    pickTarget: () => "C:\\tmp\\writefail.bin",
    writeErrorAt: 2,
    writeError: "disk full",
  });
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/writefail",
    native,
    fetchImpl: async () => streamResponse([bytes]),
    browserSave: () => {},
  });
  let err = null;
  try {
    await d.downloadAttachment(att);
  } catch (e) {
    err = e;
  }
  ok(err instanceof Error, "expected Error");
  equal(err.message, "disk full");
  equal(calls.abort.length, 1);
  equal(calls.finish.length, 0);
  equal(transfers.size, 0);
});

await test("download_finish failure aborts the temp transfer and surfaces the error", async () => {
  const { att, bytes } = makeAtt({ id: "finishfail", bytes: bytesPattern(1024, 4) });
  const { native, calls } = makeNative({
    pickTarget: () => "C:\\tmp\\finishfail.bin",
    finishError: "rename failed",
  });
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/finishfail",
    native,
    fetchImpl: async () => streamResponse([bytes]),
    browserSave: () => {},
  });
  let err = null;
  try {
    await d.downloadAttachment(att);
  } catch (e) {
    err = e;
  }
  ok(err instanceof Error, "expected Error");
  equal(err.message, "rename failed");
  equal(calls.abort.length, 1);
  equal(calls.finish.length, 1);
});

await test("Save As dialog failure rejects meaningfully without fetching", async () => {
  const { att } = makeAtt({ id: "dialogfail" });
  const { native, calls } = makeNative({ pickError: "dialog unavailable" });
  let fetched = false;
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/file",
    native,
    fetchImpl: async () => {
      fetched = true;
      return streamResponse([]);
    },
    browserSave: () => {},
  });
  let err = null;
  try {
    await d.downloadAttachment(att);
  } catch (e) {
    err = e;
  }
  ok(err instanceof Error, "expected Error");
  equal(err.message, "dialog unavailable");
  equal(fetched, false);
  equal(calls.begin.length, 0);
});

console.log("Browser downloader fallback (Blob + anchor)");

await test("browser fallback preserves exact bytes and original Unicode filename", async () => {
  const { att, bytes } = makeAtt({
    id: "browser-1",
    bytes: bytesPattern(200_000, 13),
    filename: "گزارش نهایی (۲) — نسخه نهایی.bin",
  });
  const saved = [];
  const progress = [];
  const fetchCalls = [];
  const d = dl.createDownloader({
    fileUrlFor: (a) => `http://127.0.0.1:8787${a.url}?token=tok`,
    native: null,
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init });
      return streamResponse([bytes], { headers: { "content-length": String(bytes.byteLength) } });
    },
    browserSave: (blob, filename) => saved.push({ blob, filename }),
  });
  const result = await d.downloadAttachment(att, { onProgress: (p) => progress.push(p) });
  deepEqual(result, { status: "browser", filename: att.filename });
  equal(saved.length, 1, "browserSave called once");
  equal(saved[0].filename, att.filename);
  ok(saved[0].blob instanceof Blob, "browserSave receives a Blob");
  const savedBytes = Buffer.from(await saved[0].blob.arrayBuffer());
  equal(savedBytes.length, bytes.byteLength);
  ok(savedBytes.equals(Buffer.from(bytes)), "browser blob bytes must match exactly");
  equal(fetchCalls[0].url, "http://127.0.0.1:8787/api/files/att-1?token=tok");
  equal(progress[0].percent, 0);
  equal(progress[progress.length - 1].percent, 100);
});

await test("browser fallback maps HTTP errors to ApiError and network failures to NetworkError", async () => {
  const { att } = makeAtt({ id: "browser-err" });
  const saved = [];
  const d = dl.createDownloader({
    fileUrlFor: () => "http://x/file",
    native: null,
    fetchImpl: async () =>
      new Response(JSON.stringify({ error: "file not found" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      }),
    browserSave: (blob, filename) => saved.push({ blob, filename }),
  });
  let err = null;
  try {
    await d.downloadAttachment(att);
  } catch (e) {
    err = e;
  }
  ok(err instanceof api.ApiError, "expected ApiError");
  equal(err.status, 404);
  equal(saved.length, 0, "no browser save on error");

  const d2 = dl.createDownloader({
    fileUrlFor: () => "http://x/file",
    native: null,
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
    browserSave: () => {},
  });
  let err2 = null;
  try {
    await d2.downloadAttachment(att);
  } catch (e) {
    err2 = e;
  }
  ok(err2 instanceof api.NetworkError, "expected NetworkError");
});

console.log("describeDownloadError mappings");

await test("describeDownloadError produces specific localized messages", () => {
  const { t } = makeFakeT();
  const name = "report (final).bin";

  equal(
    dl.describeDownloadError(new api.ApiError(401, "authentication required"), name, t),
    `chat.downloadErrAuth(name=${name})`
  );
  equal(
    dl.describeDownloadError(new api.ApiError(403, "forbidden"), name, t),
    `chat.downloadErrForbidden(name=${name})`
  );
  equal(
    dl.describeDownloadError(new api.ApiError(404, "file not found"), name, t),
    `chat.downloadErrMissing(name=${name})`
  );
  equal(
    dl.describeDownloadError(new api.ApiError(410, "gone"), name, t),
    `chat.downloadErrMissing(name=${name})`
  );
  equal(
    dl.describeDownloadError(new api.ApiError(500, "disk quota exceeded"), name, t),
    `chat.downloadErrServerDetail(name=${name},detail=disk quota exceeded)`
  );
  equal(
    dl.describeDownloadError(new api.ApiError(503, "request failed with status 503"), name, t),
    `chat.downloadErrServer(name=${name},status=503)`
  );
  equal(
    dl.describeDownloadError(new api.NetworkError("download interrupted"), name, t),
    `chat.downloadErrNetwork(name=${name})`
  );
  equal(
    dl.describeDownloadError(new Error("disk full"), name, t),
    `chat.downloadErrSave(name=${name},detail=disk full)`
  );
  equal(
    dl.describeDownloadError(new Error("connection reset"), name, t),
    `chat.downloadErrNetwork(name=${name})`
  );
  equal(dl.describeDownloadError(null, "", t), `chat.downloadFailed(name=file)`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
