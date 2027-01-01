import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  Activity,
  AlertTriangle,
  Bell,
  BellRing,
  FolderOpen,
  Globe2,
  Info,
  Keyboard,
  Loader2,
  LogOut,
  Mic,
  Minimize2,
  Monitor,
  MonitorUp,
  Moon,
  Pencil,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Volume2,
} from "lucide-react";
import { Modal } from "./Modal";
import { Avatar } from "./Avatar";
import { Logo } from "./Logo";
import { ProfileBadgeChip } from "./ProfileCard";
import { DEFAULT_RTC, DEFAULT_SHORTCUTS, desktopSettings, errText, useStore } from "../lib/store";
import { tauri } from "../lib/tauri";
import { voiceEngine } from "../lib/voice";
import {
  captureResolutionLabel,
  roundedFrameRate,
  sanitizeMediaQuality,
  voiceProfile,
  voiceProfileFor,
  voiceProfileSummary,
} from "../lib/mediaQuality";
import type {
  DesktopShortcutConflict,
  MediaQualitySettings,
  RtcSettings,
  SoundEventKey,
} from "../lib/types";
import { DEFAULT_SOUNDS, soundSettings } from "../lib/sound";
import { formatNumber, useT, type TFn } from "../i18n";
import { resolveEffectiveMotion, usePrefersReducedMotion } from "../lib/motion";
import { ScreenQualityControls, VoiceQualityControl } from "./QualityControls";
import { ConnectionIntelligence } from "./ConnectionIntelligence";

type Tab = "general" | "connection" | "voice" | "desktop" | "sounds" | "about";

export function SettingsModal({ open }: { open: boolean }) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const settingsTab = useStore((s) => s.settingsTab);
  const closeSettings = useStore((s) => s.closeSettings);
  const [tab, setTab] = useState<Tab>("general");

  useEffect(() => {
    if (open) setTab(settingsTab);
  }, [open, settingsTab]);

  return (
    <Modal
      open={open}
      onClose={closeSettings}
      title={t("settings.title")}
      icon={<Settings size={20} />}
      size="lg"
    >
      <div className="settings-shell">
        <div className="tabs settings-tabs" role="tablist" aria-orientation="vertical">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "general"}
            className={`tab ${tab === "general" ? "active" : ""}`}
            onClick={() => setTab("general")}
          >
            <SlidersHorizontal size={16} aria-hidden="true" />
            <span>{t("settings.tabGeneral")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "connection"}
            className={`tab ${tab === "connection" ? "active" : ""}`}
            onClick={() => setTab("connection")}
            data-testid="settings-tab-connection"
          >
            <Activity size={16} aria-hidden="true" />
            <span>{t("settings.tabConnection")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "voice"}
            className={`tab ${tab === "voice" ? "active" : ""}`}
            onClick={() => setTab("voice")}
          >
            <Volume2 size={16} aria-hidden="true" />
            <span>{t("settings.tabVoice")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "desktop"}
            className={`tab ${tab === "desktop" ? "active" : ""}`}
            onClick={() => setTab("desktop")}
          >
            <Monitor size={16} aria-hidden="true" />
            <span>{t("settings.tabDesktop")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "sounds"}
            className={`tab ${tab === "sounds" ? "active" : ""}`}
            onClick={() => setTab("sounds")}
          >
            <BellRing size={16} aria-hidden="true" />
            <span>{t("settings.tabSounds")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "about"}
            className={`tab ${tab === "about" ? "active" : ""}`}
            onClick={() => setTab("about")}
          >
            <Info size={16} aria-hidden="true" />
            <span>{t("settings.tabAbout")}</span>
          </button>
        </div>

        <div className="settings-content">
          {tab === "general" && <GeneralTab />}
          {tab === "connection" && <ConnectionIntelligence />}
          {tab === "voice" && <VoiceTab />}
          {tab === "desktop" && <DesktopTab />}
          {tab === "sounds" && <SoundsTab />}
          {tab === "about" && <AboutTab />}
        </div>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ general

function GeneralTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const me = useStore((s) => s.me);
  const myProfile = useStore((s) => s.myProfile);
  const openProfileEditor = useStore((s) => s.openProfileEditor);
  const openSettings = useStore((s) => s.openSettings);
  const server = useStore((s) => s.server);
  const session = useStore((s) => s.session);
  const connection = useStore((s) => s.connection);
  const appInfo = useStore((s) => s.appInfo);
  const isDesktop = useStore((s) => s.isDesktop);
  const settings = useStore((s) => s.settings);
  const setLanguage = useStore((s) => s.setLanguage);
  const updateDesktopSettings = useStore((s) => s.updateDesktopSettings);
  const signOut = useStore((s) => s.signOut);
  const clientChangeServer = useStore((s) => s.clientChangeServer);
  const pushToast = useStore((s) => s.pushToast);
  const [confirmOut, setConfirmOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const desktop = desktopSettings(settings);
  const reduceMotion = desktop.reduceMotion;
  const animationsEnabled = desktop.animationsEnabled;
  const animationIntensity = desktop.animationIntensity;
  const osReduce = usePrefersReducedMotion();
  const effectiveMotion = resolveEffectiveMotion(
    { animationsEnabled, animationIntensity, reduceMotion },
    osReduce
  );
  const intensityLevels = ["reduced", "normal", "enhanced"] as const;

  const onIntensityKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    const rtl = getComputedStyle(e.currentTarget).direction === "rtl";
    const dir = rtl ? -1 : 1;
    const delta =
      e.key === "ArrowRight" ? dir : e.key === "ArrowLeft" ? -dir : e.key === "ArrowDown" ? 1 : -1;
    const idx = intensityLevels.indexOf(animationIntensity);
    const next = intensityLevels[(idx + delta + intensityLevels.length) % intensityLevels.length];
    if (next !== animationIntensity) updateDesktopSettings({ animationIntensity: next });
    e.currentTarget.querySelector<HTMLButtonElement>(`[data-animation-intensity="${next}"]`)?.focus();
  };

  const isHost = session?.mode === "host";

  const openFolder = async () => {
    try {
      await tauri.openDataFolder();
    } catch (e) {
      pushToast("error", errText(e));
    }
  };

  const doSignOut = async () => {
    setBusy(true);
    try {
      await signOut();
    } finally {
      setBusy(false);
      setConfirmOut(false);
    }
  };

  const doChangeServer = async () => {
    setBusy(true);
    try {
      await clientChangeServer();
    } finally {
      setBusy(false);
      setConfirmOut(false);
    }
  };

  const connKey =
    connection.status === "online"
      ? "common.connected"
      : connection.status === "offline"
        ? "common.disconnected"
        : connection.status === "reconnecting"
          ? "main.reconnectingShort"
          : "common.connecting";

  return (
    <div className="settings-tab">
      <section className="settings-section">
        <h3 className="section-title">
          <ShieldCheck size={17} />
          {t("settings.accountSection")}
        </h3>
        {me && (
          <div className="settings-account">
            <Avatar user={me} size={48} presence={me.presence} online />
            <div className="settings-account-text">
              <div className="settings-account-name">
                {me.display_name}
                {me.is_owner && <span className="tag tag-owner">{t("common.owner")}</span>}
              </div>
              <div className="settings-account-tag ltr" dir="ltr">
                @{me.username}
              </div>
              {myProfile?.custom_status && (
                <div className="settings-account-status" dir="auto">
                  {myProfile.custom_status}
                </div>
              )}
              {myProfile && myProfile.badges.length > 0 && (
                <div className="settings-account-badges">
                  {myProfile.badges.map((b) => (
                    <ProfileBadgeChip key={b.id} badge={b} />
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              className="btn btn-secondary btn-sm settings-profile-edit"
              onClick={() => openProfileEditor()}
              data-testid="settings-edit-profile"
            >
              <Pencil size={14} aria-hidden="true" />
              {t("profile.edit")}
            </button>
          </div>
        )}
        <dl className="kv-list">
          <div className="kv-row">
            <dt>{t("settings.server")}</dt>
            <dd>{server?.name ?? session?.serverName ?? "—"}</dd>
          </div>
          <div className="kv-row">
            <dt>{t("settings.mode")}</dt>
            <dd>{__SIOW_EDITION__ === "host" && isHost ? t("settings.modeHost") : t("settings.modeClient")}</dd>
          </div>
          <div className="kv-row">
            <dt>{t("settings.connection")}</dt>
            <dd>
              <span className={`conn-dot conn-${connection.status}`} />
              {t(connKey)}
            </dd>
          </div>
          <div className="kv-row">
            <dt>{__SIOW_EDITION__ === "host" ? t("connect.address") : t("connect.clientServerLabel")}</dt>
            <dd className="ltr" dir="ltr" data-testid="settings-server-address">
              {session?.baseUrl ?? "—"}
            </dd>
          </div>
        </dl>
        <button
          type="button"
          className="btn btn-secondary btn-sm settings-open-intel"
          onClick={() => openSettings("connection")}
          data-testid="settings-open-connection-intel"
        >
          <Activity size={14} aria-hidden="true" />
          {t("settings.openConnectionIntel")}
        </button>
        {__SIOW_EDITION__ === "client" && (
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void doChangeServer()}
            disabled={busy}
            data-testid="settings-change-server"
          >
            <Globe2 size={14} aria-hidden="true" />
            {t("connect.clientChangeServer")}
          </button>
        )}
        {!confirmOut ? (
          <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirmOut(true)}>
            <LogOut size={15} className="flip-rtl" />
            {t("settings.signOut")}
          </button>
        ) : (
          <div className="signout-confirm">
            <span>{__SIOW_EDITION__ === "host" && isHost ? t("settings.signOutHostConfirm") : t("settings.signOutConfirm")}</span>
            <div className="signout-confirm-actions">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmOut(false)} disabled={busy}>
                {t("common.cancel")}
              </button>
              <button type="button" className="btn btn-danger btn-sm" onClick={() => void doSignOut()} disabled={busy}>
                {busy ? <Loader2 size={14} className="spin" /> : <LogOut size={14} className="flip-rtl" />}
                {__SIOW_EDITION__ === "host" && isHost ? t("hostDash.stop") : t("settings.signOut")}
              </button>
            </div>
          </div>
        )}
      </section>

      <section className="settings-section">
        <h3 className="section-title">
          <Globe2 size={15} aria-hidden="true" />
          {t("settings.language")}
        </h3>
        <div className="lang-options">
          <button
            type="button"
            className={`lang-card ${lang === "fa" ? "active" : ""}`}
            onClick={() => setLanguage("fa")}
            aria-pressed={lang === "fa"}
          >
            <span className="lang-card-native">فارسی</span>
          </button>
          <button
            type="button"
            className={`lang-card ${lang === "en" ? "active" : ""}`}
            onClick={() => setLanguage("en")}
            aria-pressed={lang === "en"}
          >
            <span className="lang-card-native">English</span>
          </button>
        </div>
      </section>

      <section className="settings-section motion-settings" data-testid="motion-settings">
        <h3 className="section-title">
          <Play size={15} aria-hidden="true" />
          {t("settings.motionSection")}
        </h3>
        <label className="check">
          <input
            type="checkbox"
            data-setting-animations-enabled
            checked={animationsEnabled}
            onChange={(e) => updateDesktopSettings({ animationsEnabled: e.target.checked })}
          />
          <span>{t("desktop.animationsEnabled")}</span>
        </label>
        <p className="field-hint">{t("desktop.animationsEnabledHint")}</p>
        <div className="motion-intensity-field">
          <span className="field-label" id="motion-intensity-label">
            {t("desktop.animationIntensity")}
          </span>
          <div
            className="segmented"
            role="radiogroup"
            aria-labelledby="motion-intensity-label"
            data-setting-animation-intensity
            onKeyDown={onIntensityKeyDown}
          >
            {intensityLevels.map((level) => {
              const active = animationIntensity === level;
              return (
                <button
                  key={level}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  tabIndex={active ? 0 : -1}
                  data-animation-intensity={level}
                  className={`segmented-btn ${active ? "active" : ""}`}
                  onClick={() => {
                    if (!active) updateDesktopSettings({ animationIntensity: level });
                  }}
                >
                  {t(`desktop.animationIntensity.${level}`)}
                </button>
              );
            })}
          </div>
          <p className="field-hint">{t("desktop.animationIntensityHint")}</p>
        </div>
        <div
          className={`motion-effective-hint motion-level-${effectiveMotion}`}
          data-motion-effective={effectiveMotion}
          role="status"
          aria-live="polite"
        >
          {t("desktop.motionEffective", { level: t(`desktop.motionLevel.${effectiveMotion}`) })}
        </div>
        {osReduce && animationsEnabled && (
          <p className="field-hint" data-motion-os-note>
            {t("desktop.motionOsReduced")}
          </p>
        )}
        {reduceMotion && animationsEnabled && (
          <p className="field-hint" data-motion-legacy-note>
            {t("desktop.motionLegacyReduced")}
          </p>
        )}
        <label className="check">
          <input
            type="checkbox"
            data-setting-reduce-motion
            checked={reduceMotion}
            onChange={(e) => updateDesktopSettings({ reduceMotion: e.target.checked })}
          />
          <span>{t("desktop.reduceMotion")}</span>
        </label>
        <p className="field-hint">{t("desktop.reduceMotionHint")}</p>
      </section>

      {isDesktop && appInfo && (
        <section className="settings-section">
          <h3 className="section-title">
            <FolderOpen size={17} />
            {t("settings.dataDir")}
          </h3>
          <div className="data-dir-row">
            <code className="data-dir ltr" dir="ltr">
              {appInfo.dataDir}
            </code>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openFolder()}>
              <FolderOpen size={15} />
              {t("settings.openFolder")}
            </button>
          </div>
        </section>
      )}
    </div>
  );
}

// -------------------------------------------------------------------- voice

interface MicTest {
  stream: MediaStream;
  ctx: AudioContext;
  timer: number;
  src: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
}

function VoiceTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const settings = useStore((s) => s.settings);
  const updateSettings = useStore((s) => s.updateSettings);
  const pushToast = useStore((s) => s.pushToast);

  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [devicesReady, setDevicesReady] = useState(false);
  const [enumError, setEnumError] = useState(false);
  const [permBusy, setPermBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [level, setLevel] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);
  const testRef = useRef<MicTest | null>(null);

  const inputId = settings.audio?.inputId ?? "";
  const outputId = settings.audio?.outputId ?? "";

  const [rtc, setRtc] = useState<RtcSettings>(() => ({ ...DEFAULT_RTC, ...(settings.rtc ?? {}) }));

  const voice = useStore((s) => s.voice);
  const mediaQuality = sanitizeMediaQuality(settings.mediaQuality);
  const updateMediaQuality = (patch: Partial<MediaQualitySettings>) => {
    updateSettings({ mediaQuality: { ...mediaQuality, ...patch } });
  };

  const capture = voice.screenCapture;
  const screenResLabel = capture ? captureResolutionLabel(capture) : null;
  const screenFps = capture ? roundedFrameRate(capture.frameRate) ?? capture.fps : null;
  const requestedShare = mediaQuality.screenShare;
  const screenLimited = Boolean(
    capture &&
      ((requestedShare.resolution !== "source" && screenResLabel !== requestedShare.resolution) ||
        (capture.frameRate !== null && capture.frameRate + 1.5 < requestedShare.fps))
  );
  const voiceStatus = !voice.joined
    ? t("quality.voiceNext")
    : voice.voiceProfileLive === mediaQuality.voice
      ? t("quality.voiceLive")
      : t("quality.voiceApplying");

  const refreshDevices = useCallback(async () => {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      const list = await navigator.mediaDevices.enumerateDevices();
      setDevices(list);
      setEnumError(false);
    } catch {
      setEnumError(true);
    } finally {
      // Only offer the permission prompt once enumeration has settled, so the
      // button never flashes for users whose devices are already available.
      setDevicesReady(true);
    }
  }, []);

  useEffect(() => {
    void refreshDevices();
    const md = navigator.mediaDevices;
    if (md?.addEventListener) {
      const onChange = () => void refreshDevices();
      md.addEventListener("devicechange", onChange);
      return () => md.removeEventListener("devicechange", onChange);
    }
  }, [refreshDevices]);

  const stopTest = useCallback(() => {
    const cur = testRef.current;
    if (cur) {
      testRef.current = null;
      window.clearInterval(cur.timer);
      try {
        cur.src.disconnect();
      } catch {
        // ignore
      }
      try {
        void cur.ctx.close();
      } catch {
        // ignore
      }
      try {
        cur.stream.getTracks().forEach((tr) => tr.stop());
      } catch {
        // ignore
      }
    }
    setTesting(false);
    setLevel(0);
  }, []);

  useEffect(() => () => stopTest(), [stopTest]);

  const startTest = async (id: string) => {
    setMicError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicError(t("voice.micUnsupported"));
      return;
    }
    try {
      const audio: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true };
      if (id) audio.deviceId = { exact: id };
      const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
      const Ctor: typeof AudioContext | undefined =
        (window as any).AudioContext || (window as any).webkitAudioContext;
      if (!Ctor) {
        stream.getTracks().forEach((tr) => tr.stop());
        setMicError(t("voice.micUnsupported"));
        return;
      }
      const ctx = new Ctor();
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.5;
      src.connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      let last = 0;
      const timer = window.setInterval(() => {
        try {
          analyser.getFloatTimeDomainData(buf);
          let sum = 0;
          for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
          const rms = Math.sqrt(sum / buf.length);
          const lvl = Math.min(1, Math.max(0, (rms - 0.004) * 7));
          if (Math.abs(lvl - last) > 0.02) {
            last = lvl;
            setLevel(lvl);
          }
        } catch {
          // ignore
        }
      }, 70);
      testRef.current = { stream, ctx, timer, src, analyser };
      setTesting(true);
      void refreshDevices();
    } catch (e) {
      const name = (e as DOMException)?.name ?? "";
      if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
        setMicError(t("voice.micDenied"));
      } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
        setMicError(t("voice.noMic"));
      } else if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
        setMicError(t("voice.micBusy"));
      } else {
        setMicError(t("voice.errMicFailed"));
      }
    }
  };

  const requestAccess = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setMicError(t("voice.micUnsupported"));
      return;
    }
    setPermBusy(true);
    setEnumError(false);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((tr) => tr.stop());
      await refreshDevices();
    } catch (e) {
      const name = (e as DOMException)?.name ?? "";
      setMicError(name === "NotAllowedError" ? t("voice.micDenied") : t("voice.errMicFailed"));
      await refreshDevices();
    } finally {
      setPermBusy(false);
    }
  };

  const toggleTest = () => {
    if (testing) stopTest();
    else void startTest(inputId);
  };

  const onInputChange = (v: string) => {
    stopTest();
    setMicError(null);
    updateSettings({ audio: { inputId: v, outputId } });
    void voiceEngine.applyAudioSettings();
  };

  const onOutputChange = (v: string) => {
    updateSettings({ audio: { inputId, outputId: v } });
    void voiceEngine.applyAudioSettings();
  };

  const saveRtc = () => {
    updateSettings({ rtc: { ...rtc } });
    pushToast("success", t("settings.rtcSaved"));
  };

  const inputs = devices.filter((d) => d.kind === "audioinput" && d.deviceId && d.deviceId !== "default");
  const outputs = devices.filter((d) => d.kind === "audiooutput" && d.deviceId && d.deviceId !== "default");
  const outputsSupported =
    typeof (HTMLMediaElement.prototype as any).setSinkId === "function" && outputs.length > 0;
  const rtcEmpty =
    !rtc.stunUrls.trim() && !rtc.turnUrl.trim();

  return (
    <div className="settings-tab">
      <section className="settings-section">
        <div className="settings-section-head">
          <h3 className="section-title">
            <Volume2 size={17} />
            {t("settings.devicesTitle")}
          </h3>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void refreshDevices()}
            title={t("common.refresh")}
          >
            <RefreshCw size={14} />
            {t("common.refresh")}
          </button>
        </div>

        <div className="form-grid two">
          <label className="field">
            <span>{t("voice.audioInput")}</span>
            <select className="input" value={inputId} onChange={(e) => onInputChange(e.target.value)}>
              <option value="">{t("voice.defaultDevice")}</option>
              {inputs.map((d, i) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `${t("voice.audioInput")} ${i + 1}`}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>{t("voice.audioOutput")}</span>
            <select
              className="input"
              value={outputId}
              onChange={(e) => onOutputChange(e.target.value)}
              disabled={!outputsSupported}
            >
              <option value="">{t("voice.defaultDevice")}</option>
              {outputs.map((d, i) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || `${t("voice.audioOutput")} ${i + 1}`}
                </option>
              ))}
            </select>
            {devicesReady && !outputsSupported && !enumError && (
              <small className="field-hint">
                {outputs.length === 0 ? t("settings.noOutputDevices") : t("voice.noAudioOutput")}
              </small>
            )}
          </label>
        </div>

        {enumError && (
          <div className="notice notice-warn">
            <AlertTriangle size={15} />
            <span>{t("voice.enableDevices")}</span>
          </div>
        )}

        {devicesReady && inputs.length === 0 && !enumError && (
          <div className="mic-access-row">
            <span className="field-hint">{t("voice.enableDevices")}</span>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void requestAccess()} disabled={permBusy}>
              {permBusy ? <Loader2 size={14} className="spin" /> : <Mic size={14} />}
              {t("voice.enableDevices")}
            </button>
          </div>
        )}

        <div className="mic-test">
          <div className="mic-test-head">
            <span className="addr-label">{t("voice.micLevel")}</span>
            <button
              type="button"
              className={`btn btn-sm ${testing ? "btn-danger" : "btn-secondary"}`}
              onClick={toggleTest}
            >
              {testing ? <Square size={13} /> : <Mic size={14} />}
              {testing ? t("voice.micTestStop") : t("voice.micTest")}
            </button>
          </div>
          <div className="mic-level" role="meter" aria-label={t("voice.micLevel")} aria-valuenow={Math.round(level * 100)} aria-valuemin={0} aria-valuemax={100}>
            <div
              className={`mic-level-fill ${level > 0.12 ? "hot" : ""}`}
              style={{ width: `${Math.round(level * 100)}%` }}
            />
          </div>
          {testing && <div className="field-hint">{t("voice.testingMic")}</div>}
          {micError && (
            <div className="form-error" role="alert">
              <AlertTriangle size={15} />
              <span>{micError}</span>
            </div>
          )}
        </div>
      </section>

      <section className="settings-section">
        <h3 className="section-title">
          <MonitorUp size={17} />
          {t("quality.sectionTitle")}
        </h3>

        <div className="quality-active" role="status" aria-live="polite" data-testid="active-quality">
          <span className="quality-active-title">{t("quality.activeTitle")}</span>
          <div className="quality-active-row">
            <span className="quality-active-key">{t("quality.activeVoice")}</span>
            <span className="quality-active-val ltr" dir="ltr">
              {voice.joined && voice.voiceProfileLive
                ? voiceProfileSummary(voiceProfile(voice.voiceProfileLive))
                : t("quality.notInCall")}
            </span>
          </div>
          <div className="quality-active-row">
            <span className="quality-active-key">{t("quality.activeScreen")}</span>
            <span className="quality-active-val">
              {capture && screenResLabel && screenFps !== null
                ? t("quality.screenLive", {
                    resolution: screenResLabel,
                    fps: screenFps,
                    kbps: capture.bitrateKbps,
                  })
                : voice.screenSharing
                  ? t("quality.screenRestarting")
                  : t("quality.notSharing")}
            </span>
          </div>
          {screenLimited && (
            <div className="quality-limited">
              <AlertTriangle size={13} />
              <span>
                {t("quality.systemLimited", {
                  resolution: screenResLabel ?? "—",
                  fps: screenFps ?? capture?.fps ?? "—",
                })}
              </span>
            </div>
          )}
        </div>

        <div className="quality-block">
          <VoiceQualityControl
            value={mediaQuality.voice}
            onChange={(nextVoice) => updateMediaQuality({ voice: nextVoice })}
          />
          <div className="quality-summary-row">
            <span className="field-hint">{voiceStatus}</span>
            <span className="quality-profile ltr" dir="ltr">
              {voiceProfileSummary(voiceProfileFor(mediaQuality))}
            </span>
          </div>
        </div>

        <div className="quality-block">
          <h4 className="quality-block-title">{t("quality.screenTitle")}</h4>
          <ScreenQualityControls
            quality={requestedShare}
            onChange={(screenShare) => updateMediaQuality({ screenShare })}
          />
          <div className="field-hint">{t("quality.screenNext")}</div>
        </div>
      </section>

      <section className="settings-section">
        <h3 className="section-title">
          <Globe2 size={17} />
          {t("voice.rtcTitle")}
        </h3>
        <div className="form-grid two">
          <label className="field">
            <span>{t("voice.stunLabel")}</span>
            <textarea
              className="input textarea ltr"
              dir="ltr"
              rows={2}
              value={rtc.stunUrls}
              onChange={(e) => setRtc((r) => ({ ...r, stunUrls: e.target.value }))}
              placeholder={"stun:stun.l.google.com:19302\nstun:stun1.l.google.com:19302"}
              spellCheck={false}
            />
          </label>
          <div className="rtc-turn-fields">
            <label className="field">
              <span>{t("voice.turnLabel")}</span>
              <input
                className="input ltr"
                dir="ltr"
                value={rtc.turnUrl}
                onChange={(e) => setRtc((r) => ({ ...r, turnUrl: e.target.value }))}
                placeholder={t("voice.turnPlaceholder")}
                spellCheck={false}
              />
            </label>
            <div className="form-grid two">
              <label className="field">
                <span>{t("voice.turnUser")}</span>
                <input
                  className="input ltr"
                  dir="ltr"
                  value={rtc.turnUsername}
                  onChange={(e) => setRtc((r) => ({ ...r, turnUsername: e.target.value }))}
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              <label className="field">
                <span>{t("voice.turnCred")}</span>
                <input
                  className="input ltr"
                  dir="ltr"
                  type="password"
                  value={rtc.turnCredential}
                  onChange={(e) => setRtc((r) => ({ ...r, turnCredential: e.target.value }))}
                  autoComplete="new-password"
                />
              </label>
            </div>
          </div>
        </div>
        <label className="check">
          <input
            type="checkbox"
            checked={rtc.preferRelay}
            onChange={(e) => setRtc((r) => ({ ...r, preferRelay: e.target.checked }))}
          />
          <span>{t("voice.preferRelay")}</span>
        </label>
        {rtcEmpty && (
          <div className="notice notice-warn">
            <AlertTriangle size={15} />
            <span>{t("voice.rtcNoServers")}</span>
          </div>
        )}
        <div className="rtc-actions">
          <button type="button" className="btn btn-primary btn-sm" onClick={saveRtc}>
            <Save size={15} />
            {t("common.save")}
          </button>
          <span className="field-hint">{t("voice.rtcSavedNext")}</span>
        </div>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------ desktop

function shortcutActionLabel(t: ReturnType<typeof useT>, action: string): string {
  if (action === "show_focus") return t("desktop.shortcutShowFocus");
  if (action === "toggle_mic") return t("desktop.shortcutToggleMic");
  if (action === "toggle_dnd") return t("desktop.shortcutToggleDnd");
  return t("desktop.shortcutsSection");
}

function DesktopTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const isDesktop = useStore((s) => s.isDesktop);
  const settings = useStore((s) => s.settings);
  const updateDesktopSettings = useStore((s) => s.updateDesktopSettings);
  const setDnd = useStore((s) => s.setDnd);
  const setStartWithWindows = useStore((s) => s.setStartWithWindows);
  const saveShortcuts = useStore((s) => s.saveShortcuts);
  const desktopRefreshState = useStore((s) => s.desktopRefreshState);
  const shortcutConflicts = useStore((s) => s.shortcutConflicts);
  const pushToast = useStore((s) => s.pushToast);

  const d = desktopSettings(settings);
  const [testing, setTesting] = useState(false);
  const [autoBusy, setAutoBusy] = useState(false);
  const [shortcuts, setShortcuts] = useState({ ...d.shortcuts });
  const [savingShortcuts, setSavingShortcuts] = useState(false);

  useEffect(() => {
    if (!isDesktop) return;
    void desktopRefreshState();
  }, [isDesktop, desktopRefreshState]);

  useEffect(() => {
    setShortcuts({ ...d.shortcuts });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d.shortcuts.showFocus, d.shortcuts.toggleMic, d.shortcuts.toggleDnd]);

  if (!isDesktop) {
    return (
      <div className="settings-tab">
        <div className="notice notice-info desktop-only-notice">
          <Monitor size={17} />
          <span>{t("desktop.onlyDesktop")}</span>
        </div>
      </div>
    );
  }

  const sendTest = async () => {
    setTesting(true);
    try {
      const shown = await tauri.desktopNotify(
        t("desktop.testTitle"),
        t("desktop.testBody"),
        `test:${Date.now()}`
      );
      pushToast(shown ? "success" : "info", t(shown ? "desktop.testSent" : "desktop.testSuppressed"));
    } catch {
      pushToast("error", t("desktop.testFailed"));
    } finally {
      setTesting(false);
    }
  };

  const toggleAutostart = async (checked: boolean) => {
    setAutoBusy(true);
    try {
      await setStartWithWindows(checked);
    } catch {
      pushToast("error", t("desktop.autostartFailed"));
    } finally {
      setAutoBusy(false);
    }
  };

  const dirtyShortcuts =
    shortcuts.showFocus.trim() !== d.shortcuts.showFocus ||
    shortcuts.toggleMic.trim() !== d.shortcuts.toggleMic ||
    shortcuts.toggleDnd.trim() !== d.shortcuts.toggleDnd;

  const applyShortcuts = async (next: typeof shortcuts, okMessage: string) => {
    setSavingShortcuts(true);
    try {
      const report = await saveShortcuts({
        showFocus: next.showFocus.trim(),
        toggleMic: next.toggleMic.trim(),
        toggleDnd: next.toggleDnd.trim(),
      });
      if ((report.conflicts?.length ?? 0) === 0) {
        pushToast("success", okMessage);
      } else {
        pushToast("error", t("desktop.shortcutConflict", {
          action: shortcutActionLabel(t, report.conflicts[0].action),
          error: report.conflicts[0].error,
        }));
      }
    } catch (e) {
      pushToast("error", errText(e));
    } finally {
      setSavingShortcuts(false);
    }
  };

  const conflicts: DesktopShortcutConflict[] = shortcutConflicts;

  return (
    <div className="settings-tab">
      <section className="settings-section">
        <h3 className="section-title">
          <Bell size={17} />
          {t("desktop.notificationsSection")}
        </h3>
        <label className="check">
          <input
            type="checkbox"
            checked={d.notificationsEnabled}
            onChange={(e) => updateDesktopSettings({ notificationsEnabled: e.target.checked })}
          />
          <span>{t("desktop.notifications")}</span>
        </label>
        <p className="field-hint">{t("desktop.notificationsHint")}</p>
        <label className="check">
          <input
            type="checkbox"
            checked={d.notificationPreviews}
            disabled={!d.notificationsEnabled}
            onChange={(e) => updateDesktopSettings({ notificationPreviews: e.target.checked })}
          />
          <span>{t("desktop.previews")}</span>
        </label>
        <p className="field-hint">{t("desktop.previewsHint")}</p>
        <label className="check">
          <input type="checkbox" checked={d.dnd} onChange={(e) => setDnd(e.target.checked)} />
          <span>
            <Moon size={14} aria-hidden="true" /> {t("desktop.dnd")}
          </span>
        </label>
        <p className="field-hint">{t("desktop.dndHint")}</p>
        <div className="desktop-test-row">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void sendTest()} disabled={testing}>
            {testing ? <Loader2 size={14} className="spin" /> : <BellRing size={14} />}
            {t("desktop.test")}
          </button>
        </div>
      </section>

      <section className="settings-section">
        <h3 className="section-title">
          <Minimize2 size={17} />
          {t("desktop.traySection")}
        </h3>
        <p className="field-hint">{t("desktop.trayHint")}</p>
        <label className="check">
          <input
            type="checkbox"
            checked={d.minimizeToTray}
            onChange={(e) => updateDesktopSettings({ minimizeToTray: e.target.checked })}
          />
          <span>{t("desktop.minimizeToTray")}</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={d.closeToTray}
            onChange={(e) => updateDesktopSettings({ closeToTray: e.target.checked })}
          />
          <span>{t("desktop.closeToTray")}</span>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={d.startWithWindows}
            disabled={autoBusy}
            onChange={(e) => void toggleAutostart(e.target.checked)}
          />
          <span>
            <Power size={14} aria-hidden="true" /> {t("desktop.startWithWindows")}
          </span>
          {autoBusy && <Loader2 size={14} className="spin" />}
        </label>
        <p className="field-hint">{t("desktop.startWithWindowsHint")}</p>
      </section>

      <section className="settings-section">
        <h3 className="section-title">
          <Keyboard size={17} />
          {t("desktop.shortcutsSection")}
        </h3>
        <p className="field-hint">{t("desktop.shortcutsHint")}</p>
        <div className="form-grid three">
          <label className="field">
            <span>{t("desktop.shortcutShowFocus")}</span>
            <input
              className="input ltr"
              dir="ltr"
              value={shortcuts.showFocus}
              placeholder={DEFAULT_SHORTCUTS.showFocus}
              spellCheck={false}
              maxLength={80}
              onChange={(e) => setShortcuts((s) => ({ ...s, showFocus: e.target.value }))}
              disabled={savingShortcuts}
            />
          </label>
          <label className="field">
            <span>{t("desktop.shortcutToggleMic")}</span>
            <input
              className="input ltr"
              dir="ltr"
              value={shortcuts.toggleMic}
              placeholder={DEFAULT_SHORTCUTS.toggleMic}
              spellCheck={false}
              maxLength={80}
              onChange={(e) => setShortcuts((s) => ({ ...s, toggleMic: e.target.value }))}
              disabled={savingShortcuts}
            />
          </label>
          <label className="field">
            <span>{t("desktop.shortcutToggleDnd")}</span>
            <input
              className="input ltr"
              dir="ltr"
              value={shortcuts.toggleDnd}
              placeholder={DEFAULT_SHORTCUTS.toggleDnd}
              spellCheck={false}
              maxLength={80}
              onChange={(e) => setShortcuts((s) => ({ ...s, toggleDnd: e.target.value }))}
              disabled={savingShortcuts}
            />
          </label>
        </div>
        <p className="field-hint">{t("desktop.micShortcutHint")}</p>
        {conflicts.length > 0 && (
          <div className="shortcut-conflicts" role="alert">
            {conflicts.map((c, i) => (
              <div key={`${c.action}:${c.accelerator}:${i}`} className="shortcut-conflict-row">
                <AlertTriangle size={14} />
                <span>
                  {t("desktop.shortcutConflict", {
                    action: shortcutActionLabel(t, c.action),
                    error: c.error || c.accelerator,
                  })}
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="rtc-actions desktop-shortcut-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void applyShortcuts(shortcuts, t("desktop.shortcutsSaved"))}
            disabled={savingShortcuts || !dirtyShortcuts}
          >
            {savingShortcuts ? <Loader2 size={14} className="spin" /> : <Save size={14} />}
            {t("desktop.saveShortcuts")}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              const defaults = { ...DEFAULT_SHORTCUTS };
              setShortcuts(defaults);
              void applyShortcuts(defaults, t("desktop.shortcutsSaved"));
            }}
            disabled={savingShortcuts}
          >
            <RotateCcw size={14} />
            {t("desktop.restoreDefaults")}
          </button>
        </div>
      </section>
    </div>
  );
}

// ------------------------------------------------------------------- sounds

const SOUND_GROUPS: { titleKey: string; events: { key: SoundEventKey; labelKey: string }[] }[] = [
  {
    titleKey: "sounds.groupVoice",
    events: [
      { key: "voiceJoin", labelKey: "sounds.event.voiceJoin" },
      { key: "voiceLeave", labelKey: "sounds.event.voiceLeave" },
      { key: "voiceDisconnect", labelKey: "sounds.event.voiceDisconnect" },
      { key: "voiceReconnect", labelKey: "sounds.event.voiceReconnect" },
      { key: "shareStart", labelKey: "sounds.event.shareStart" },
      { key: "shareStop", labelKey: "sounds.event.shareStop" },
    ],
  },
  {
    titleKey: "sounds.groupSelf",
    events: [
      { key: "selfJoin", labelKey: "sounds.event.selfJoin" },
      { key: "selfLeave", labelKey: "sounds.event.selfLeave" },
      { key: "selfDisconnect", labelKey: "sounds.event.selfDisconnect" },
      { key: "selfReconnect", labelKey: "sounds.event.selfReconnect" },
    ],
  },
  {
    titleKey: "sounds.groupMessages",
    events: [
      { key: "message", labelKey: "sounds.event.message" },
      { key: "mention", labelKey: "sounds.event.mention" },
    ],
  },
];

function soundEventRow(
  key: SoundEventKey,
  labelKey: string,
  prefs: ReturnType<typeof soundSettings>,
  updateSoundSettings: (patch: { events?: Partial<Record<SoundEventKey, boolean>> }) => void,
  testSound: (key: SoundEventKey) => void,
  t: TFn
) {
  return (
    <div className="sound-event-row" key={key} data-sound-event={key}>
      <label className="check sound-event-check">
        <input
          type="checkbox"
          checked={prefs.events[key]}
          disabled={!prefs.enabled}
          onChange={(e) => updateSoundSettings({ events: { [key]: e.target.checked } })}
        />
        <span>{t(labelKey)}</span>
      </label>
      <button
        type="button"
        className="btn btn-ghost btn-sm sound-preview-btn"
        onClick={() => testSound(key)}
        aria-label={t("sounds.previewAria", { event: t(labelKey) })}
        title={t("sounds.previewAria", { event: t(labelKey) })}
      >
        <Play size={13} aria-hidden="true" />
        <span>{t("sounds.preview")}</span>
      </button>
    </div>
  );
}

function SoundsTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const settings = useStore((s) => s.settings);
  const updateSoundSettings = useStore((s) => s.updateSoundSettings);
  const testSound = useStore((s) => s.testSound);
  const pushToast = useStore((s) => s.pushToast);
  const prefs = soundSettings(settings);
  const dnd = desktopSettings(settings).dnd;
  const mutedByDnd = dnd && prefs.respectDnd;
  const volumePercent = Math.round(prefs.volume * 100);

  const statusText = !prefs.enabled
    ? t("sounds.statusOff")
    : mutedByDnd
      ? t("sounds.statusMutedByDnd")
      : t("sounds.statusActive");

  return (
    <div className="settings-tab sounds-tab" data-testid="sounds-tab">
      <section className="settings-section">
        <h3 className="section-title">
          <Volume2 size={17} />
          {t("sounds.effectsSection")}
        </h3>
        <label className="check">
          <input
            type="checkbox"
            data-testid="sounds-enabled"
            checked={prefs.enabled}
            onChange={(e) => updateSoundSettings({ enabled: e.target.checked })}
          />
          <span>{t("sounds.enabled")}</span>
        </label>
        <p className="field-hint">{t("sounds.enabledHint")}</p>
        <div className="sound-volume-row">
          <label className="sound-volume-label" htmlFor="sounds-volume">
            {t("sounds.volume")}
          </label>
          <input
            id="sounds-volume"
            data-testid="sounds-volume"
            type="range"
            min={0}
            max={100}
            step={5}
            value={volumePercent}
            disabled={!prefs.enabled}
            aria-valuetext={t("sounds.volumeValue", { percent: formatNumber(volumePercent, lang) })}
            onChange={(e) => updateSoundSettings({ volume: Math.max(0, Math.min(1, Number(e.target.value) / 100)) })}
          />
          <span className="sound-volume-value" aria-hidden="true">
            {t("sounds.volumeValue", { percent: formatNumber(volumePercent, lang) })}
          </span>
        </div>
        <p className="field-hint sound-status" role="status" aria-live="polite" data-testid="sounds-status">
          {statusText}
        </p>
      </section>

      <section className="settings-section">
        <h3 className="section-title">
          <Moon size={17} />
          {t("sounds.dndSection")}
        </h3>
        <label className="check">
          <input
            type="checkbox"
            data-testid="sounds-respect-dnd"
            checked={prefs.respectDnd}
            onChange={(e) => updateSoundSettings({ respectDnd: e.target.checked })}
          />
          <span>{t("sounds.respectDnd")}</span>
        </label>
        <p className="field-hint">{t("sounds.respectDndHint")}</p>
        <p className={`field-hint sound-dnd-state ${dnd ? "is-on" : ""}`}>
          {dnd ? t("sounds.dndActive") : t("sounds.dndInactive")}
        </p>
      </section>

      <section className="settings-section">
        <h3 className="section-title">
          <SlidersHorizontal size={17} />
          {t("sounds.eventsSection")}
        </h3>
        <p className="field-hint">{t("sounds.eventsHint")}</p>
        {SOUND_GROUPS.map((group) => (
          <div className="sound-group" key={group.titleKey}>
            <h4 className="sound-group-title">{t(group.titleKey)}</h4>
            {group.events.map((ev) =>
              soundEventRow(ev.key, ev.labelKey, prefs, updateSoundSettings, testSound, t)
            )}
          </div>
        ))}
        <div className="rtc-actions sounds-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              updateSoundSettings({
                enabled: DEFAULT_SOUNDS.enabled,
                volume: DEFAULT_SOUNDS.volume,
                respectDnd: DEFAULT_SOUNDS.respectDnd,
                events: { ...DEFAULT_SOUNDS.events },
              });
              pushToast("success", t("sounds.restored"));
            }}
          >
            <RotateCcw size={14} aria-hidden="true" />
            {t("sounds.restoreDefaults")}
          </button>
        </div>
      </section>
    </div>
  );
}

// -------------------------------------------------------------------- about

function AboutTab() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const appInfo = useStore((s) => s.appInfo);
  const isDesktop = useStore((s) => s.isDesktop);
  const pushToast = useStore((s) => s.pushToast);

  const openFolder = async () => {
    try {
      await tauri.openDataFolder();
    } catch (e) {
      pushToast("error", errText(e));
    }
  };

  return (
    <div className="settings-tab">
      <div className="about-head">
        <Logo size={56} />
        <div>
          <h2>
            {t("settings.aboutTitle")}{" "}
            <span className="about-version">v{appInfo?.version ?? "1.0.0"}</span>
          </h2>
        </div>
      </div>
      {isDesktop && appInfo && (
        <div className="data-dir-row">
          <div className="data-dir-info">
            <span className="addr-label">
              <FolderOpen size={13} />
              {t("settings.dataDir")}
            </span>
            <code className="data-dir ltr" dir="ltr">
              {appInfo.dataDir}
            </code>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openFolder()}>
            <FolderOpen size={15} />
            {t("settings.openFolder")}
          </button>
        </div>
      )}
    </div>
  );
}
