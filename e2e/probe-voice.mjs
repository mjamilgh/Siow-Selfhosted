import {
  startHeadlessServer, startStaticServer, makeTempDir, launchBrowser, apiJson, apiLogin, apiCreateInvite, sleep, waitFor, newLoggedPage,
} from "./lib.mjs";

const PORT = 38990;
const BASE = `http://127.0.0.1:${PORT}`;
const server = await startHeadlessServer({ dataDir: makeTempDir("siow-voice-probe-"), port: PORT, name: "Voice Probe", ownerUser: "owner", ownerPass: "OwnerPass!123" });
const owner = await apiLogin(BASE, "owner", "OwnerPass!123");
const inv1 = server.info.active_invite_code;
const inv2 = (await apiCreateInvite(BASE, owner.token)).code;
for (const [code, u, d] of [[inv1, "alice", "Alice"], [inv2, "bob", "Bob"]]) {
  const r = await apiJson(BASE, "/api/auth/register", { method: "POST", body: { invite_code: code, username: u, display_name: d, password: "Password!123" } });
  if (r.status !== 200) throw new Error(r.text);
}
const web = await startStaticServer();
const browser = await launchBrowser({ headless: true, extraArgs: ["--auto-select-desktop-capture-source=Entire screen"] });
const logs = [];
async function loginPage(username, password) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await ctx.addInitScript(({ base, name }) => {
    localStorage.setItem("siow.settings.v1", JSON.stringify({
      language: "en",
      lastClient: { baseUrl: base, serverName: "Voice Probe", userName: name, displayName: name[0].toUpperCase() + name.slice(1) },
    }));
  }, { base: BASE, name: username });
  const page = await newLoggedPage(ctx, username, logs);
  await page.goto(web.url);
  await page.locator(".welcome-title").waitFor();
  await page.locator(".mode-card .btn", { hasText: /Continue as/ }).click();
  await page.locator(".connect-inner").waitFor();
  await page.locator('form.auth-form input[autocomplete="current-password"]').fill(password);
  await page.locator('form.auth-form button[type="submit"]').click();
  await page.locator(".app-shell").waitFor();
  await page.waitForFunction(() => !document.querySelector(".conn-banner"));
  return page;
}
try {
  const A = await loginPage("alice", "Password!123");
  const B = await loginPage("bob", "Password!123");
  for (const [p, label] of [[A, "A"], [B, "B"]]) {
    await p.locator(".sidebar .channel", { hasText: "Lounge" }).click();
    await p.locator('[data-testid="voice-bar-leave"]').waitFor({ timeout: 15000 });
  }
  await waitFor(async () => (await A.locator(".peer-state.peer-connected").count()) > 0 && (await B.locator(".peer-state.peer-connected").count()) > 0, "connected", 30000);
  console.log("connected");
  // Sample speaking classes on both for 8 seconds
  for (let i = 0; i < 16; i++) {
    const a = await A.evaluate(() => ({
      tiles: Array.from(document.querySelectorAll(".voice-member-tile")).map((t) => `${t.textContent.trim().slice(0, 24)}|${t.className}`),
      panel: Array.from(document.querySelectorAll(".voice-panel-member")).map((t) => t.className),
    }));
    const b = await B.evaluate(() => ({
      tiles: Array.from(document.querySelectorAll(".voice-member-tile")).map((t) => `${t.textContent.trim().slice(0, 24)}|${t.className}`),
      panel: Array.from(document.querySelectorAll(".voice-panel-member")).map((t) => t.className),
    }));
    console.log(i, "A:", JSON.stringify(a), "\n   B:", JSON.stringify(b));
    await sleep(500);
  }
  // Measure raw fake mic RMS in page A using its own AudioContext
  const rms = await A.evaluate(async () => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    src.connect(an);
    const buf = new Float32Array(512);
    let max = 0, samples = [];
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let j = 0; j < buf.length; j++) sum += buf[j] * buf[j];
      const v = Math.sqrt(sum / buf.length);
      max = Math.max(max, v);
      samples.push(Number(v.toFixed(4)));
    }
    stream.getTracks().forEach((t) => t.stop());
    return { max, samples: samples.slice(0, 20), ctxState: ctx.state, label: stream.getAudioTracks()[0]?.label };
  });
  console.log("raw fake mic RMS:", JSON.stringify(rms));
  // Inspect app's audio context via monkeypatched AudioContext? Not available now. Check console logs
  console.log(logs.filter((l) => /voice|audio|analyser/i.test(l)).slice(0, 20).join("\n"));
} finally {
  await browser.close();
  await web.close();
  await server.stop();
}
