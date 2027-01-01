#!/usr/bin/env node
// Pure-media-quality unit checks (no browser/server needed).
// Runs the real TypeScript module via Node's type stripping (Node >= 22.6 / 24).
import assert from "node:assert/strict";
import {
  CUSTOM_BITRATE_DEFAULT_KBPS,
  CUSTOM_BITRATE_MAX_KBPS,
  CUSTOM_BITRATE_MIN_KBPS,
  DEFAULT_MEDIA_QUALITY,
  DEFAULT_SCREEN_SHARE_QUALITY,
  SCREEN_FPS_OPTIONS,
  SCREEN_PRESETS,
  SCREEN_PRESET_BITRATES_KBPS,
  SCREEN_RESOLUTIONS,
  VOICE_PROFILES,
  VOICE_QUALITY_PROFILES,
  captureInfoEqual,
  captureResolutionLabel,
  defaultMediaQuality,
  encoderScaleDown,
  mungeOpusSdp,
  readCaptureInfo,
  roundedFrameRate,
  sanitizeMediaQuality,
  sanitizeScreenShareQuality,
  screenProfile,
  screenVideoConstraints,
  standardCaptureLabel,
  voiceProfile,
  voiceProfileFor,
  voiceProfileSummary,
} from "../src/lib/mediaQuality.ts";

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`  PASS  ${name}`);
}

console.log("Media quality unit checks");

check("supported options and defaults", () => {
  assert.deepEqual([...SCREEN_RESOLUTIONS], ["480p", "720p", "1080p", "source"]);
  assert.deepEqual([...SCREEN_FPS_OPTIONS], [15, 30, 60]);
  assert.deepEqual([...SCREEN_PRESETS], ["low", "balanced", "high", "custom"]);
  assert.deepEqual([...VOICE_QUALITY_PROFILES], ["low", "balanced", "high"]);
  assert.deepEqual(DEFAULT_SCREEN_SHARE_QUALITY, {
    resolution: "720p",
    fps: 30,
    preset: "balanced",
    customBitrateKbps: CUSTOM_BITRATE_DEFAULT_KBPS,
  });
  assert.deepEqual(defaultMediaQuality(), { screenShare: DEFAULT_SCREEN_SHARE_QUALITY, voice: "balanced" });
  assert.notEqual(defaultMediaQuality().screenShare, defaultMediaQuality().screenShare, "returns fresh objects");
  assert.equal(CUSTOM_BITRATE_MIN_KBPS, 300);
  assert.equal(CUSTOM_BITRATE_MAX_KBPS, 12000);
});

check("invalid / missing values fall back to defaults with identical structure", () => {
  const fallback = DEFAULT_MEDIA_QUALITY;
  for (const raw of [undefined, null, 0, "x", [], {}, { voice: "max", screenShare: "720p" }]) {
    const clean = sanitizeMediaQuality(raw);
    assert.deepEqual(clean, fallback);
    assert.deepEqual(Object.keys(clean).sort(), ["screenShare", "voice"]);
    assert.deepEqual(Object.keys(clean.screenShare).sort(), ["customBitrateKbps", "fps", "preset", "resolution"]);
  }
  assert.deepEqual(sanitizeScreenShareQuality({ resolution: "8k", fps: 144, preset: "cinema", customBitrateKbps: "abc" }), fallback.screenShare);
  assert.deepEqual(sanitizeMediaQuality({ voice: "high", screenShare: { resolution: "source", fps: 60, preset: "custom", customBitrateKbps: 9000 } }), {
    voice: "high",
    screenShare: { resolution: "source", fps: 60, preset: "custom", customBitrateKbps: 9000 },
  });
});

check("custom bitrate is clamped into 300..12000 and rounded", () => {
  assert.equal(sanitizeScreenShareQuality({ customBitrateKbps: 1 }).customBitrateKbps, 300);
  assert.equal(sanitizeScreenShareQuality({ customBitrateKbps: 999999 }).customBitrateKbps, 12000);
  assert.equal(sanitizeScreenShareQuality({ customBitrateKbps: 1500.6 }).customBitrateKbps, 1501);
  assert.equal(sanitizeScreenShareQuality({ customBitrateKbps: "2500" }).customBitrateKbps, 2500);
  assert.equal(sanitizeScreenShareQuality({ customBitrateKbps: Infinity }).customBitrateKbps, CUSTOM_BITRATE_DEFAULT_KBPS);
  assert.equal(sanitizeMediaQuality({ voice: 5 }).voice, "balanced");
});

check("serialized defaults survive a JSON round-trip unchanged (same structure fa/en)", () => {
  const style = sanitizeMediaQuality({ voice: "low", screenShare: { resolution: "1080p", fps: 60, preset: "custom", customBitrateKbps: 4200 } });
  const roundTrip = sanitizeMediaQuality(JSON.parse(JSON.stringify(style)));
  assert.deepEqual(roundTrip, style);
  assert.deepEqual(Object.keys(roundTrip.screenShare), ["resolution", "fps", "preset", "customBitrateKbps"]);
  assert.deepEqual(Object.keys(roundTrip), ["screenShare", "voice"]);
});

check("screen profiles map presets to bitrate and degradation preference", () => {
  assert.equal(screenProfile(undefined).resolution, "720p");
  assert.equal(screenProfile(undefined).fps, 30);
  assert.equal(screenProfile(undefined).bitrateKbps, 2500);
  const low = screenProfile({ resolution: "480p", fps: 15, preset: "low", customBitrateKbps: 3000 });
  assert.deepEqual(
    { w: low.width, h: low.height, fps: low.fps, kbps: low.bitrateKbps, deg: low.degradationPreference },
    { w: 854, h: 480, fps: 15, kbps: SCREEN_PRESET_BITRATES_KBPS.low, deg: "maintain-framerate" }
  );
  const high = screenProfile({ resolution: "1080p", fps: 60, preset: "high", customBitrateKbps: 3000 });
  assert.deepEqual(
    { w: high.width, h: high.height, fps: high.fps, kbps: high.bitrateKbps, deg: high.degradationPreference },
    { w: 1920, h: 1080, fps: 60, kbps: SCREEN_PRESET_BITRATES_KBPS.high, deg: "maintain-resolution" }
  );
  const custom = screenProfile({ resolution: "source", fps: 30, preset: "custom", customBitrateKbps: 1500 });
  assert.deepEqual(
    { w: custom.width, h: custom.height, kbps: custom.bitrateKbps, deg: custom.degradationPreference },
    { w: null, h: null, kbps: 1500, deg: "balanced" }
  );
  const clamped = screenProfile({ resolution: "720p", fps: 30, preset: "custom", customBitrateKbps: 999999 });
  assert.equal(clamped.bitrateKbps, 12000);
});

check("capture constraints cap dimensions and fps (ideal+max) and leave source unconstrained", () => {
  const c480 = screenVideoConstraints({ resolution: "480p", fps: 15, preset: "low", customBitrateKbps: 3000 });
  assert.deepEqual(c480, { frameRate: { ideal: 15, max: 15 }, width: { max: 854 }, height: { max: 480 } });
  const cSrc = screenVideoConstraints({ resolution: "source", fps: 60, preset: "high", customBitrateKbps: 3000 });
  assert.deepEqual(cSrc, { frameRate: { ideal: 60, max: 60 } });
  assert.equal("width" in cSrc, false);
  assert.equal("height" in cSrc, false);
});

check("encoder downscaling only when capture exceeds the selected resolution", () => {
  const p480 = screenProfile({ resolution: "480p", fps: 15, preset: "low", customBitrateKbps: 3000 });
  const p720 = screenProfile({ resolution: "720p", fps: 30, preset: "balanced", customBitrateKbps: 3000 });
  const pSrc = screenProfile({ resolution: "source", fps: 30, preset: "balanced", customBitrateKbps: 3000 });
  assert.equal(encoderScaleDown({ width: 1280, height: 720 }, p480), 1.5);
  assert.equal(encoderScaleDown({ width: 1920, height: 1080 }, p480), 2.25);
  assert.equal(encoderScaleDown({ width: 1280, height: 720 }, p720) ?? undefined, undefined);
  assert.equal(encoderScaleDown({ width: 1280, height: 720 }, pSrc), undefined);
  assert.equal(encoderScaleDown({ width: 0, height: 0 }, p480), undefined);
  // 1280x720 scaled by 1.5 gives the 480p class.
  const info = readCaptureInfo({ width: 1280, height: 720, frameRate: 30 }, { resolution: "480p", fps: 15, preset: "low", customBitrateKbps: 3000 }, p480, 1.5);
  assert.deepEqual({ w: info.width, h: info.height, fps: info.frameRate, kbps: info.bitrateKbps }, { w: 853, h: 480, fps: 15, kbps: 800 });
  assert.equal(captureResolutionLabel(info), "480p");
});

check("actual capture info reflects track settings and clamps fps to the profile", () => {
  const q = { resolution: "720p", fps: 30, preset: "balanced", customBitrateKbps: 3000 };
  const p = screenProfile(q);
  const info = readCaptureInfo({ width: 1920, height: 1080, frameRate: 41.7 }, q, p, 2.25);
  assert.equal(info.width, 853);
  assert.equal(info.height, 480);
  assert.equal(info.frameRate, 30);
  assert.equal(info.bitrateKbps, 2500);
  assert.equal(info.resolution, "720p");
  // Non-standard source sizes keep WxH; browser-limited fps is reported honestly.
  const srcQ = { resolution: "source", fps: 60, preset: "high", customBitrateKbps: 3000 };
  const srcP = screenProfile(srcQ);
  const src = readCaptureInfo({ width: 1000, height: 600, frameRate: 24 }, srcQ, srcP);
  assert.equal(captureResolutionLabel(src), "1000×600");
  assert.equal(src.frameRate, 24);
  assert.equal(src.bitrateKbps, 6000);
  // Missing settings do not throw.
  const empty = readCaptureInfo(undefined, q, p);
  assert.deepEqual({ w: empty.width, h: empty.height, fps: empty.frameRate }, { w: null, h: null, fps: null });
  assert.equal(captureResolutionLabel(empty), "—");
  assert.equal(roundedFrameRate(29.98), 30);
  assert.equal(roundedFrameRate(0), null);
  assert.equal(roundedFrameRate(null), null);
  assert.equal(captureResolutionLabel({ width: 3840, height: 2160 }), "4K");
  assert.equal(captureResolutionLabel({ width: 2560, height: 1440 }), "1440p");
  assert.equal(captureResolutionLabel({ width: 854, height: 480 }), "480p");
  // 360p/240p are recognised by standardCaptureLabel, while the generic height-label helper shows WxH.
  assert.equal(captureResolutionLabel({ width: 640, height: 360 }), "640×360");
  assert.equal(standardCaptureLabel(640, 360), "360p");
  assert.equal(standardCaptureLabel(426, 240), "240p");
  assert.equal(standardCaptureLabel(1000, 600), null);
});

check("captureInfoEqual compares every field", () => {
  const q = { resolution: "720p", fps: 30, preset: "balanced", customBitrateKbps: 3000 };
  const a = readCaptureInfo({ width: 1280, height: 720, frameRate: 30 }, q, screenProfile(q));
  assert.equal(captureInfoEqual(a, { ...a }), true);
  assert.equal(captureInfoEqual(a, null), false);
  assert.equal(captureInfoEqual(null, null), true);
  assert.equal(captureInfoEqual(a, { ...a, bitrateKbps: a.bitrateKbps + 1 }), false);
  assert.equal(captureInfoEqual(a, { ...a, frameRate: 29.9 }), false);
});

check("voice profiles expose bitrate, stereo, DTX, FEC and priority", () => {
  assert.deepEqual(
    Object.fromEntries(
      (["low", "balanced", "high"]).map((id) => {
        const p = VOICE_PROFILES[id];
        return [id, [p.maxBitrate, p.opusMaxAverageBitrate, p.stereo, p.dtx, p.fec, p.priority]];
      })
    ),
    {
      low: [24000, 24000, false, true, true, "low"],
      balanced: [48000, 48000, false, false, true, "medium"],
      high: [96000, 96000, true, false, true, "high"],
    }
  );
  assert.equal(voiceProfileFor(undefined).id, "balanced");
  assert.equal(voiceProfileFor({ voice: "bogus" }).id, "balanced");
  assert.equal(voiceProfile("high").id, "high");
  assert.equal(voiceProfile("bogus").id, "balanced");
  assert.equal(voiceProfileSummary(voiceProfile("low")), "Opus · 24 kbps · Mono · FEC · DTX");
  assert.equal(voiceProfileSummary(voiceProfile("balanced")), "Opus · 48 kbps · Mono · FEC");
  assert.equal(voiceProfileSummary(voiceProfile("high")), "Opus · 96 kbps · Stereo · FEC");
});

const SDP = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9",
  "c=IN IP4 0.0.0.0",
  "a=rtpmap:111 opus/48000/2",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "a=rtpmap:63 red/48000/2",
  "a=fmtp:63 111/111",
  "a=rtpmap:9 G722/8000",
  "a=sendrecv",
].join("\r\n");

function opusFmtpParams(sdp, pt = "111") {
  const line = sdp.split(/\r?\n/).find((l) => l.startsWith(`a=fmtp:${pt} `));
  assert.ok(line, `expected fmtp for payload ${pt}`);
  const out = {};
  for (const part of line.slice(`a=fmtp:${pt} `.length).split(";")) {
    const [k, v] = part.split("=");
    out[k] = v;
  }
  return out;
}

check("Opus SDP munging writes profile params and preserves unrelated lines/CRLF", () => {
  const low = mungeOpusSdp(SDP, voiceProfile("low"));
  assert.equal(low.includes("\r\n"), true);
  const lowParams = opusFmtpParams(low);
  assert.equal(lowParams.minptime, "10");
  assert.equal(lowParams.useinbandfec, "1");
  assert.equal(lowParams.usedtx, "1");
  assert.equal(lowParams.stereo, "0");
  assert.equal(lowParams["sprop-stereo"], "0");
  assert.equal(lowParams.maxaveragebitrate, "24000");

  const high = mungeOpusSdp(SDP, voiceProfile("high"));
  const highParams = opusFmtpParams(high);
  assert.equal(highParams.stereo, "1");
  assert.equal(highParams["sprop-stereo"], "1");
  assert.equal(highParams.usedtx, "0");
  assert.equal(highParams.useinbandfec, "1");
  assert.equal(highParams.maxaveragebitrate, "96000");
  assert.equal(highParams.minptime, "10");

  const balanced = mungeOpusSdp(SDP, voiceProfile("balanced"));
  const balancedParams = opusFmtpParams(balanced);
  assert.equal(balancedParams.stereo, "0");
  assert.equal(balancedParams.usedtx, "0");
  assert.equal(balancedParams.maxaveragebitrate, "48000");

  // Other codecs and structure untouched; idempotent; no Opus -> untouched.
  assert.equal(high.includes("a=fmtp:63 111/111"), true);
  assert.equal(high.includes("a=rtpmap:111 opus/48000/2"), true);
  assert.equal(opusFmtpParams(high, "63").minptime, undefined);
  assert.equal(mungeOpusSdp(SDP, voiceProfile("high")) === mungeOpusSdp(SDP, voiceProfile("high")), true);
  const noOpus = "v=0\r\nm=audio 9 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\na=fmtp:0 foo=1\r\n";
  assert.equal(mungeOpusSdp(noOpus, voiceProfile("high")), noOpus);
  assert.equal(mungeOpusSdp("", voiceProfile("high")), "");
  // Multi-payload Opus with different payload numbers is handled per payload.
  const multi = [
    "v=0",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111 112",
    "a=rtpmap:111 opus/48000/2",
    "a=rtpmap:112 opus/48000/2",
    "a=fmtp:111 minptime=10",
    "a=fmtp:112 maxaveragebitrate=64000;stereo=0",
  ].join("\n");
  const m = mungeOpusSdp(multi, voiceProfile("high"));
  assert.equal(opusFmtpParams(m, "111").maxaveragebitrate, "96000");
  assert.equal(opusFmtpParams(m, "111").stereo, "1");
  assert.equal(opusFmtpParams(m, "112").maxaveragebitrate, "96000");
  assert.equal(opusFmtpParams(m, "112").stereo, "1");
  assert.equal(m.split("maxaveragebitrate").length - 1, 2, "no duplicate maxaveragebitrate");
});

console.log(`\nALL ${passed} QUALITY UNIT CHECKS PASSED`);
