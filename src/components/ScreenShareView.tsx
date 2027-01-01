import { useEffect, useRef } from "react";
import {
  AlertTriangle,
  Eye,
  EyeOff,
  Headphones,
  Loader2,
  Maximize2,
  Minimize2,
  MonitorUp,
  Radio,
  RotateCw,
  Square,
} from "lucide-react";
import { useStore } from "../lib/store";
import { voiceEngine } from "../lib/voice";
import { trapTabKey } from "../lib/focusTrap";
import { useT, formatNumber } from "../i18n";
import { StreamVideo } from "./StreamVideo";
import { ScreenQualityPill } from "./QualityControls";

function ShareNotice({ notice }: { notice: string }) {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const busy = notice === "quality.restarting";
  return (
    <div className="stream-notice" role="status" aria-live="polite" data-notice={notice}>
      {busy ? <Loader2 size={14} className="spin" /> : <AlertTriangle size={14} />}
      <span>{t(notice)}</span>
      {notice === "quality.restartBlocked" && (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => voiceEngine.retryScreenCaptureRestart()}
        >
          <RotateCw size={13} />
          {t("quality.retryRestart")}
        </button>
      )}
    </div>
  );
}

/**
 * Live screen-share surface. It renders at the top of the main column:
 *  - a banner when someone shares but we are not in voice / hid the stream,
 *  - a docked player while watching,
 *  - a full-screen overlay when expanded.
 */
export function ScreenShareView() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const voice = useStore((s) => s.voice);
  const me = useStore((s) => s.me);
  const users = useStore((s) => s.users);
  const showStream = useStore((s) => s.showStream);
  const streamExpanded = useStore((s) => s.streamExpanded);
  const setShowStream = useStore((s) => s.setShowStream);
  const toggleStreamExpanded = useStore((s) => s.toggleStreamExpanded);

  const sharerId = voice.sharerUserId;
  const joined = voice.joined;
  const myId = me?.id ?? "";
  const isLocal = Boolean(sharerId && sharerId === myId);
  const sharer =
    voice.members.find((m) => m.user.id === sharerId)?.user ?? users.find((u) => u.id === sharerId) ?? null;
  const sharerName = sharer?.display_name ?? t("voice.you");
  const stream = sharerId ? (isLocal ? voice.localScreenStream : voice.remoteScreens[sharerId] ?? null) : null;

  const overlayRef = useRef<HTMLDivElement>(null);
  const expandBtnRef = useRef<HTMLButtonElement>(null);
  const wasOverlayActive = useRef(false);
  const overlayActive = Boolean(streamExpanded && joined && stream);

  // Collapse the overlay if the share ends or we leave voice.
  useEffect(() => {
    if (streamExpanded && (!sharerId || !joined)) toggleStreamExpanded();
  }, [streamExpanded, sharerId, joined, toggleStreamExpanded]);

  // Expanded overlay is a modal dialog: focus moves inside, Tab cycles within
  // its controls, Escape collapses it, and focus returns to the dock trigger.
  useEffect(() => {
    if (!overlayActive) {
      if (wasOverlayActive.current) {
        wasOverlayActive.current = false;
        expandBtnRef.current?.focus({ preventScroll: true });
      }
      return;
    }
    wasOverlayActive.current = true;
    overlayRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        toggleStreamExpanded();
        return;
      }
      trapTabKey(e, overlayRef.current);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [overlayActive, toggleStreamExpanded]);

  if (!sharerId) return null;

  const stopLocal = () => voiceEngine.stopScreenShare(true);
  const joinVoiceToWatch = () => {
    if (voice.roomChannelId) void voiceEngine.join(voice.roomChannelId);
  };
  const peerCount = Math.max(0, voice.members.length - 1);

  // ------------------------------------------------------------ full-screen
  if (streamExpanded && joined && stream) {
    return (
      <div
        ref={overlayRef}
        className="stream-overlay"
        role="dialog"
        aria-modal="true"
        aria-label={t("main.watchStream")}
        tabIndex={-1}
      >
        <div className="stream-overlay-bar">
          <div className="stream-overlay-title">
            <span className="live-dot" />
            <MonitorUp size={18} />
            <span>{isLocal ? t("main.youAreSharing") : t("main.isSharing", { name: sharerName })}</span>
          </div>
          <div className="stream-overlay-actions">
            {isLocal && <ScreenQualityPill />}
            {isLocal && (
              <button type="button" className="btn btn-danger btn-sm" onClick={stopLocal}>
                <Square size={14} />
                {t("voice.stopShare")}
              </button>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={toggleStreamExpanded}>
              <Minimize2 size={15} />
              {t("main.shrinkStream")}
            </button>
          </div>
        </div>
        {isLocal && voice.screenNotice && <ShareNotice notice={voice.screenNotice} />}
        <div className="stream-overlay-video">
          <StreamVideo stream={stream} className="stream-video-full" muted />
        </div>
      </div>
    );
  }

  // -------------------------------------------------------- banner (collapsed)
  if (!joined) {
    return (
      <div className="stream-banner" role="status">
        <span className="live-dot" />
        <MonitorUp size={17} />
        <span className="stream-banner-text">
          {isLocal ? t("main.youAreSharing") : t("main.isSharing", { name: sharerName })}
        </span>
        {voice.roomChannelId && !voice.joining && (
          <button type="button" className="btn btn-primary btn-sm" onClick={joinVoiceToWatch}>
            <Headphones size={14} />
            {t("main.joinToWatch")}
          </button>
        )}
      </div>
    );
  }

  if (!showStream) {
    return (
      <div className="stream-banner" role="status">
        <span className="live-dot" />
        <MonitorUp size={17} />
        <span className="stream-banner-text">
          {isLocal ? t("main.youAreSharing") : t("main.isSharing", { name: sharerName })}
        </span>
        <div className="stream-banner-actions">
          {isLocal && (
            <button type="button" className="btn btn-danger btn-sm" onClick={stopLocal}>
              <Square size={14} />
              {t("voice.stopShare")}
            </button>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowStream(true)}>
            <Eye size={15} />
            {t("main.showStream")}
          </button>
        </div>
      </div>
    );
  }

  // ------------------------------------------------------------------- docked
  return (
    <section className="stream-dock" aria-label={t("main.watchStream")}>
      <div className="stream-dock-head">
        <div className="stream-dock-title">
          <span className="live-dot" />
          <MonitorUp size={16} />
          <strong>{isLocal ? t("main.youAreSharing") : t("main.isSharing", { name: sharerName })}</strong>
          <span className="stream-live-tag">{t("main.streamLive")}</span>
        </div>
        <div className="stream-dock-actions">
          {isLocal && <ScreenQualityPill />}
          {isLocal && (
            <button type="button" className="btn btn-danger btn-sm" onClick={stopLocal}>
              <Square size={14} />
              {t("voice.stopShare")}
            </button>
          )}
          <button
            ref={expandBtnRef}
            type="button"
            className="icon-btn"
            onClick={toggleStreamExpanded}
            disabled={!stream}
            title={t("main.expandStream")}
            aria-label={t("main.expandStream")}
          >
            <Maximize2 size={17} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setShowStream(false)}
            title={t("main.hideStream")}
            aria-label={t("main.hideStream")}
          >
            <EyeOff size={17} />
          </button>
        </div>
      </div>

      {isLocal && voice.screenNotice && <ShareNotice notice={voice.screenNotice} />}

      <div className="stream-dock-video">
        {stream ? (
          <StreamVideo stream={stream} className="stream-video" muted />
        ) : (
          <div className="stream-waiting">
            <span className="spinner-sm" />
            <span>{t("main.streamWaiting")}</span>
          </div>
        )}
      </div>

      <div className="stream-dock-foot">
        <span>
          <Radio size={13} />
          {isLocal
            ? peerCount > 0
              ? t("voice.sharingWithPeers", { n: formatNumber(peerCount, lang) })
              : t("voice.waitingPeers")
            : t("main.streamLive")}
        </span>
      </div>
    </section>
  );
}
