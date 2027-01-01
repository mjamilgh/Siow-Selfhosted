import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  Download,
  Globe2,
  HelpCircle,
  Lock,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Signal,
  Wifi,
  WifiOff,
  XCircle,
} from "lucide-react";
import { useStore } from "../lib/store";
import { useT, formatNumber, type TFn } from "../i18n";
import type { Lang } from "../i18n";
import {
  subscribeTransportDiagnostics,
  transportServiceHistory,
  transportSnapshot,
} from "../lib/transport";
import {
  getConnectionEvents,
  recordConnectionEvent,
  subscribeConnectionEvents,
  type ConnectionEvent,
} from "../lib/telemetry";
import {
  SERVICE_ORDERS,
  type AtiService,
  type DiagnosticsSnapshot,
  type SelectionDecision,
  type TransportHealth,
  type TransportId,
} from "../lib/ati";
import {
  buildDiagnosticReport,
  buildEventLogExport,
  downloadTextFile,
  formatDiagnosticReport,
  type ConnectionPathTestResult,
} from "../lib/connection-intel";
import { sanitizeDiagnosticText } from "../lib/privacy";
import { copyToClipboard, formatBytes } from "../lib/format";

const SERVICES: AtiService[] = ["messaging", "presence", "files", "voice", "screen"];
const TRANSPORT_ORDER: TransportId[] = [
  "wss",
  "https",
  "http2",
  "http3",
  "webrtc-p2p-udp",
  "webrtc-p2p-tcp",
  "webrtc-turn-udp",
  "webrtc-turn-tcp",
];
const TRANSPORT_SERVICES: Partial<Record<TransportId, AtiService[]>> = {
  wss: ["messaging", "presence"],
  https: ["messaging", "presence", "files"],
  "webrtc-p2p-udp": ["voice", "screen"],
  "webrtc-p2p-tcp": ["voice", "screen"],
  "webrtc-turn-udp": ["voice", "screen"],
  "webrtc-turn-tcp": ["voice", "screen"],
};
const TRANSPORT_LABEL: Record<TransportId, string> = {
  wss: "WSS",
  https: "HTTPS",
  http2: "HTTP/2",
  http3: "HTTP/3 (QUIC)",
  "webrtc-p2p-udp": "WebRTC P2P UDP",
  "webrtc-p2p-tcp": "WebRTC P2P TCP",
  "webrtc-turn-udp": "WebRTC TURN UDP",
  "webrtc-turn-tcp": "WebRTC TURN TCP",
};

type Tone = "ok" | "warn" | "bad" | "muted";

function toneForState(state: string | undefined | null): Tone {
  switch (state) {
    case "healthy":
      return "ok";
    case "degraded":
      return "warn";
    case "down":
    case "failed":
      return "bad";
    default:
      return "muted";
  }
}

function localeOf(lang: Lang): string {
  return lang === "fa" ? "fa-IR" : "en-US";
}

function fmtTimestamp(epoch: number | null | undefined, lang: Lang): string {
  if (!epoch || !Number.isFinite(epoch)) return "";
  try {
    return new Intl.DateTimeFormat(localeOf(lang), {
      dateStyle: "medium",
      timeStyle: "medium",
    }).format(new Date(epoch));
  } catch {
    return new Date(epoch).toLocaleString();
  }
}

function translateOr(t: TFn, key: string, fallback: string): string {
  const v = t(key);
  return v === key ? fallback : v;
}

function latestSnapshotTime(snap: DiagnosticsSnapshot | null): number | null {
  if (!snap) return null;
  let max = 0;
  for (const h of Object.values(snap.health)) {
    if (h.updatedAt && h.updatedAt > max) max = h.updatedAt;
  }
  for (const s of Object.values(snap.services)) {
    if (s.updatedAt > max) max = s.updatedAt;
  }
  return max > 0 ? max : null;
}

function stateLabel(t: TFn, state: string): string {
  return translateOr(t, `ci.state.${state}`, state);
}

function qualityLabel(t: TFn, q: string): string {
  return translateOr(t, `ci.quality.${q}`, q);
}

function reasonLabel(t: TFn, reason: string | undefined | null): string {
  if (!reason) return t("ci.unavailable");
  const direct = t(`ci.reason.${reason}`);
  if (direct !== `ci.reason.${reason}`) return direct;
  const prefixes: Array<[string, string]> = [
    ["failover:", "ci.reason.failoverPrefix"],
    ["no-viable-transport:", "ci.reason.noViablePrefix"],
    ["waiting:", "ci.reason.waitingPrefix"],
  ];
  for (const [prefix, key] of prefixes) {
    if (reason.startsWith(prefix)) {
      const rest = reason.slice(prefix.length);
      const failure = translateOr(t, `ci.failure.${rest}`, rest);
      return translateOr(t, key, reason).split("{failure}").join(failure);
    }
  }
  return reason;
}

function recoveryLabel(t: TFn, status: string): string {
  return translateOr(t, `ci.recovery.${status}`, status);
}

function eventTitle(t: TFn, ev: ConnectionEvent): string {
  return translateOr(t, `ci.ev.${ev.code}`, ev.message);
}

export function ConnectionIntelligence() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const connection = useStore((s) => s.connection);
  const ping = useStore((s) => s.ping);
  const voice = useStore((s) => s.voice);
  const session = useStore((s) => s.session);
  const server = useStore((s) => s.server);
  const appInfo = useStore((s) => s.appInfo);
  const isDesktop = useStore((s) => s.isDesktop);

  const [snapshot, setSnapshot] = useState<DiagnosticsSnapshot>(() => {
    const st = useStore.getState();
    return st.connection.ati ?? transportSnapshot();
  });
  const [updatedAt, setUpdatedAt] = useState<number | null>(() => latestSnapshotTime(useStore.getState().connection.ati ?? null));
  const [events, setEvents] = useState<ConnectionEvent[]>(() => getConnectionEvents());
  const [nowTick, setNowTick] = useState(0);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [severity, setSeverity] = useState<string>("all");
  const [revealInExport, setRevealInExport] = useState(false);
  const [busy, setBusy] = useState<null | "run" | "paths" | "copy" | "export">(null);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [pathResult, setPathResult] = useState<ConnectionPathTestResult | null>(null);

  const publishSnapshot = useCallback((snap: DiagnosticsSnapshot) => {
    setSnapshot(snap);
    const latest = latestSnapshotTime(snap);
    if (latest) setUpdatedAt((prev) => (prev && prev > latest ? prev : latest));
  }, []);

  useEffect(() => {
    const refresh = () => publishSnapshot(transportSnapshot());
    const unsubDiag = subscribeTransportDiagnostics(refresh);
    const unsubEvents = subscribeConnectionEvents(() => setEvents(getConnectionEvents()));
    const unsubStore = useStore.subscribe((s, prev) => {
      if (s.connection.ati && s.connection.ati !== prev.connection.ati) refresh();
    });
    // Keep timestamps/relative UI fresh without pretending new telemetry arrived.
    const id = window.setInterval(() => setNowTick((n) => n + 1), 1000);
    refresh();
    setEvents(getConnectionEvents());
    return () => {
      unsubDiag();
      unsubEvents();
      unsubStore();
      window.clearInterval(id);
    };
  }, [publishSnapshot]);

  const transportSupport = useMemo(() => {
    const map = new Map<TransportId, { supported: boolean; reason?: string }>();
    for (const tr of snapshot.transports) map.set(tr.transport, tr);
    return map;
  }, [snapshot]);

  const healthFor = useCallback(
    (transport: TransportId, service: AtiService): TransportHealth | null => {
      return snapshot.health[`${service}:${transport}`] ?? null;
    },
    [snapshot]
  );

  const fmtNum = useCallback(
    (value: number | null | undefined, digits = 0): string => {
      if (value === null || value === undefined || !Number.isFinite(value)) return t("ci.unavailable");
      const factor = Math.pow(10, digits);
      return formatNumber(Math.round(value * factor) / factor, lang);
    },
    [lang, t]
  );

  const fmtMs = useCallback(
    (value: number | null | undefined, digits = 0): string =>
      value === null || value === undefined || !Number.isFinite(value)
        ? t("ci.unavailable")
        : t("ci.ms", { n: fmtNum(value, digits) }),
    [fmtNum, t]
  );

  const fmtLoss = useCallback(
    (fraction: number | null | undefined): string =>
      fraction === null || fraction === undefined || !Number.isFinite(fraction)
        ? t("ci.unavailable")
        : t("ci.percent", { n: fmtNum(fraction * 100, 1) }),
    [fmtNum, t]
  );

  const fmtBytes = useCallback(
    (value: number | null | undefined): string =>
      value === null || value === undefined || !Number.isFinite(value)
        ? t("ci.unavailable")
        : formatBytes(value, lang),
    [lang, t]
  );

  const sanitize = useCallback(
    (text: string | null | undefined): string =>
      text ? sanitizeDiagnosticText(text) : t("ci.unavailable"),
    [t]
  );

  const connected = connection.status === "online";
  const lastUpdatedText = updatedAt ? fmtTimestamp(updatedAt, lang) : t("ci.notMeasured");
  const appState = snapshot.levels.app;
  const mediaState = snapshot.levels.media;
  const transportState = snapshot.levels.transport;
  const netEvent = snapshot.lastNetworkEvent;

  const messagingDecision = snapshot.services.messaging;
  const preferredMessaging = SERVICE_ORDERS.messaging.find((id) => transportSupport.get(id)?.supported) ?? null;
  const measured = ping.status === "ready" && ping.rttMs !== null && Number.isFinite(ping.rttMs);

  const serverUrl = session?.baseUrl ?? "";
  const maskedServer = serverUrl ? sanitizeDiagnosticText(serverUrl) : t("ci.unavailable");

  const voicePeers = voice.peerMedia ?? {};
  const peerIds = Array.from(new Set([...Object.keys(voicePeers), ...Object.keys(voice.peerStates ?? {})]));

  const filteredEvents = useMemo(() => {
    const q = query.trim().toLowerCase();
    return events
      .slice()
      .reverse()
      .filter((ev) => {
        if (category !== "all" && ev.category !== category) return false;
        if (severity !== "all" && ev.severity !== severity) return false;
        if (!q) return true;
        const haystack = [
          ev.code,
          ev.message,
          ev.detail ?? "",
          ev.transport ?? "",
          ev.service ?? "",
          eventTitle(t, ev),
        ]
          .join(" ")
          .toLowerCase();
        return haystack.includes(q);
      });
  }, [events, query, category, severity, t]);

  const runDiagnostics = useCallback(
    async (mode: "run" | "paths") => {
      if (busy) return;
      setBusy(mode);
      setActionNote(null);
      try {
        const result = await useStore.getState().runConnectionPathTests();
        setPathResult(result);
        publishSnapshot(transportSnapshot());
        if (mode === "run") {
          recordConnectionEvent({
            severity:
              result.https.ok || result.wss.ok || result.ice.status === "complete" ? "success" : "warn",
            category: "diagnostic",
            code: "diag.run",
            message: t("ci.action.run"),
          });
          setActionNote(t("ci.action.done"));
        }
      } catch (e) {
        const detail = e instanceof Error ? e.message : "failed";
        recordConnectionEvent({
          severity: "error",
          category: "diagnostic",
          code: "diag.failed",
          message: `Diagnostic action failed: ${detail}`,
          detail,
        });
        setActionNote(t("ci.action.failed"));
      } finally {
        setBusy(null);
      }
    },
    [busy, publishSnapshot, t]
  );

  const buildCurrentReport = useCallback(() => {
    const st = useStore.getState();
    const selectionHistory: Partial<
      Record<AtiService, Array<{ at: number; from: TransportId | null; to: TransportId | null; reason: string }>>
    > = {};
    for (const svc of SERVICES) selectionHistory[svc] = transportServiceHistory(svc);
    return buildDiagnosticReport({
      snapshot: transportSnapshot(),
      connection: st.connection,
      ping: st.ping,
      voice: st.voice,
      events: getConnectionEvents(),
      serverUrl: st.session?.baseUrl ?? "",
      serverVersion: st.server?.version ?? null,
      appVersion: st.appInfo?.version ?? null,
      platform: typeof navigator !== "undefined" ? navigator.platform || null : null,
      selectionHistory,
      revealIdentifiers: revealInExport,
    });
  }, [revealInExport]);

  const handleCopyReport = useCallback(async () => {
    if (busy) return;
    setBusy("copy");
    try {
      const report = buildCurrentReport();
      const ok = await copyToClipboard(formatDiagnosticReport(report));
      recordConnectionEvent({
        severity: ok ? "success" : "warn",
        category: "diagnostic",
        code: "diag.copy",
        message: ok ? "Diagnostic report copied to clipboard" : "Clipboard copy failed",
      });
      setActionNote(ok ? t("ci.action.copied") : t("ci.action.copyFailed"));
      setEvents(getConnectionEvents());
    } finally {
      setBusy(null);
    }
  }, [busy, buildCurrentReport, t]);

  const handleExportLogs = useCallback(() => {
    if (busy) return;
    setBusy("export");
    try {
      const exported = buildEventLogExport(getConnectionEvents(), { revealIdentifiers: revealInExport });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      downloadTextFile(`siow-connection-events-${stamp}.json`, JSON.stringify(exported, null, 2));
      recordConnectionEvent({
        severity: "success",
        category: "diagnostic",
        code: "diag.export",
        message: revealInExport
          ? "Event log exported with IP identifiers (explicit user opt-in)"
          : "Event log exported with identifiers masked",
      });
      setActionNote(t("ci.action.exported"));
      setEvents(getConnectionEvents());
    } catch {
      setActionNote(t("ci.action.failed"));
    } finally {
      setBusy(null);
    }
  }, [busy, revealInExport, t]);

  const handleRefresh = useCallback(() => {
    publishSnapshot(transportSnapshot());
    setEvents(getConnectionEvents());
    setActionNote(t("ci.action.refreshed"));
  }, [publishSnapshot, t]);

  const transportCapabilityNote = (id: TransportId, supported: boolean, reason?: string): string => {
    if (supported) {
      if (id === "http2" || id === "http3") return t("ci.notIndependentlySelectable");
      return t("ci.supported");
    }
    return reasonLabel(t, reason);
  };

  const renderHealthLine = (transport: TransportId, service: AtiService) => {
    const h = healthFor(transport, service);
    if (!h) {
      return (
        <div className="ci-health-line is-missing" key={`${transport}-${service}`}>
          <span className="ci-chip">{t(`ci.service.${service}`)}</span>
          <span className="ci-muted">{t("ci.notMeasured")}</span>
        </div>
      );
    }
    const tone = !h.supported
      ? "muted"
      : !h.available
        ? "bad"
        : h.quality === "good"
          ? "ok"
          : h.quality === "fair"
            ? "warn"
            : h.quality === "poor"
              ? "warn"
              : "muted";
    return (
      <div className="ci-health-line" key={`${transport}-${service}`}>
        <div className="ci-health-line-head">
          <span className="ci-chip">{t(`ci.service.${service}`)}</span>
          <span className={`ci-badge tone-${tone}`}>
            {h.quality === "unknown" ? t("ci.notMeasured") : qualityLabel(t, h.quality)}
          </span>
          <span className="ci-health-score">
            {t("ci.score")}: {fmtNum(h.score, 0)}
          </span>
          {h.mediaVerified && (
            <span className="ci-badge tone-ok">
              <CheckCircle2 size={12} aria-hidden="true" />
              {t("ci.rtpVerified")}
            </span>
          )}
          {!h.available && h.samples > 0 && (
            <span className="ci-badge tone-bad">{t("ci.down")}</span>
          )}
        </div>
        <div className="ci-health-metrics">
          <span>
            {t("ci.latency")}: {fmtMs(h.latencyMs, 0)}
          </span>
          <span>
            {t("ci.jitter")}: {fmtMs(h.jitterMs, 1)}
          </span>
          <span>
            {t("ci.loss")}: {fmtLoss(h.packetLoss)}
          </span>
          <span>
            {t("ci.throughput")}:{" "}
            {h.throughputKbps === null ? t("ci.unavailable") : t("ci.kbps", { n: fmtNum(h.throughputKbps, 0) })}
          </span>
          <span>
            {t("ci.samples")}: {fmtNum(h.samples, 0)}
          </span>
        </div>
        <div className="ci-health-times">
          <span>
            {t("ci.lastSuccess")}:{" "}
            {h.lastSuccessAt ? fmtTimestamp(h.lastSuccessAt, lang) : t("ci.notMeasured")}
          </span>
          <span>
            {t("ci.lastFailure")}:{" "}
            {h.lastFailureAt
              ? `${fmtTimestamp(h.lastFailureAt, lang)} (${translateOr(t, `ci.failure.${h.lastFailure ?? "unknown"}`, h.lastFailure ?? "unknown")})`
              : t("ci.unavailable")}
          </span>
          {h.detail && <span className="ci-mono ci-wrap">{sanitize(h.detail)}</span>}
        </div>
      </div>
    );
  };

  const renderDecision = (service: AtiService) => {
    const d: SelectionDecision | undefined = snapshot.services[service];
    if (!d) return null;
    const history = transportServiceHistory(service);
    const preferred = SERVICE_ORDERS[service].find((id) => transportSupport.get(id)?.supported) ?? null;
    return (
      <div className="ci-service" key={service} data-testid={`ci-service-${service}`}>
        <div className="ci-service-head">
          <strong>{t(`ci.service.${service}`)}</strong>
          <span className={`ci-badge tone-${toneForState(d.state === "degraded" ? "degraded" : d.state === "exhausted" || d.state === "failing" ? "down" : d.state === "active" ? "healthy" : "unknown")}`}>
            {stateLabel(t, d.state)}
          </span>
          {d.fallbackActive && (
            <span className="ci-badge tone-warn">
              <AlertTriangle size={12} aria-hidden="true" />
              {t("ci.fallbackActive")}
            </span>
          )}
        </div>
        <div className="ci-kv-grid">
          <div>
            <span className="ci-k">{t("ci.preferred")}</span>
            <span className="ci-v">
              {preferred ? TRANSPORT_LABEL[preferred] : t("ci.unavailable")}
            </span>
          </div>
          <div>
            <span className="ci-k">{t("ci.selected")}</span>
            <span className="ci-v">
              {d.transport ? TRANSPORT_LABEL[d.transport] : t("ci.notMeasured")}
            </span>
          </div>
          <div>
            <span className="ci-k">{t("ci.health")}</span>
            <span className="ci-v">
              {d.health === null ? t("ci.notMeasured") : `${fmtNum(d.health, 0)} / 100`}
            </span>
          </div>
          <div>
            <span className="ci-k">{t("ci.confirmed")}</span>
            <span className="ci-v">
              {d.confirmed ? t("ci.yes") : t("ci.no")}
            </span>
          </div>
          <div>
            <span className="ci-k">{t("ci.reason")}</span>
            <span className="ci-v ci-mono">{reasonLabel(t, d.reason)}</span>
          </div>
          <div>
            <span className="ci-k">{t("ci.fallbackFrom")}</span>
            <span className="ci-v">
              {d.fallbackFrom ? `${TRANSPORT_LABEL[d.fallbackFrom]}${d.fallbackReason ? ` (${reasonLabel(t, d.fallbackReason)})` : ""}` : t("ci.none")}
            </span>
          </div>
          <div>
            <span className="ci-k">{t("ci.recovery")}</span>
            <span className="ci-v">
              {recoveryLabel(t, d.recovery.status)}
              {d.recovery.attempt > 0 ? ` · ${t("ci.attempt", { n: fmtNum(d.recovery.attempt) })}` : ""}
              {d.recovery.retryDelayMs !== null ? ` · ${t("ci.nextRetry", { ms: fmtNum(d.recovery.retryDelayMs) })}` : ""}
              {` · ${t("ci.budgetRemaining", { n: fmtNum(d.recovery.budgetRemaining) })}`}
            </span>
          </div>
          <div>
            <span className="ci-k">{t("ci.updated")}</span>
            <span className="ci-v">{d.updatedAt ? fmtTimestamp(d.updatedAt, lang) : t("ci.notMeasured")}</span>
          </div>
        </div>
        <div className="ci-candidates">
          {d.candidates.map((c) => (
            <span
              key={c.transport}
              className={`ci-candidate ${c.supported ? "" : "is-unsupported"} ${c.available ? "is-available" : ""}`}
              title={c.supported ? undefined : reasonLabel(t, c.supportedReason)}
            >
              <span className="ci-candidate-name">{TRANSPORT_LABEL[c.transport] ?? c.transport}</span>
              <span>
                {c.supported
                  ? c.available
                    ? `${qualityLabel(t, c.quality)} · ${fmtNum(c.score, 0)}`
                    : t("ci.unavailable")
                  : reasonLabel(t, c.supportedReason)}
              </span>
              {c.supported && (
                <span className="ci-candidate-meta">
                  {t("ci.latency")} {fmtMs(c.latencyMs)} · {t("ci.loss")} {fmtLoss(c.packetLoss)}
                </span>
              )}
            </span>
          ))}
        </div>
        {history.length > 0 && (
          <div className="ci-history">
            <div className="ci-subhead">{t("ci.recentSwitches")}</div>
            <ul>
              {history
                .slice()
                .reverse()
                .slice(0, 5)
                .map((h, idx) => (
                  <li key={`${h.at}-${idx}`}>
                    <span className="ci-muted">{fmtTimestamp(h.at, lang)}</span>
                    <span>
                      {h.from ? TRANSPORT_LABEL[h.from] : t("ci.none")} → {h.to ? TRANSPORT_LABEL[h.to] : t("ci.none")}
                    </span>
                    <span className="ci-mono">{reasonLabel(t, h.reason)}</span>
                  </li>
                ))}
            </ul>
          </div>
        )}
      </div>
    );
  };

  const pathResultNode = pathResult ? (
    <div className="ci-path-result" data-testid="ci-path-result">
      <div className="ci-path-row">
        <span className="ci-k">HTTPS</span>
        <span className={`ci-badge tone-${pathResult.https.ok ? "ok" : pathResult.https.attempted ? "bad" : "muted"}`}>
          {pathResult.https.ok
            ? t("ci.ms", { n: fmtNum(pathResult.https.latencyMs) })
            : pathResult.https.attempted
              ? t("ci.failed")
              : t("ci.notMeasured")}
        </span>
        {pathResult.https.detail && <span className="ci-mono ci-wrap">{sanitize(pathResult.https.detail)}</span>}
      </div>
      <div className="ci-path-row">
        <span className="ci-k">WSS</span>
        <span className={`ci-badge tone-${pathResult.wss.ok ? "ok" : pathResult.wss.attempted ? "bad" : "muted"}`}>
          {pathResult.wss.ok
            ? t("ci.ms", { n: fmtNum(pathResult.wss.rttMs) })
            : pathResult.wss.attempted
              ? t("ci.failed")
              : t("ci.notMeasured")}
        </span>
        {pathResult.wss.detail && <span className="ci-mono ci-wrap">{sanitize(pathResult.wss.detail)}</span>}
      </div>
      <div className="ci-path-row">
        <span className="ci-k">{t("ci.iceGather")}</span>
        <span className={`ci-badge tone-${pathResult.ice.status === "complete" ? "ok" : pathResult.ice.status === "unsupported" ? "muted" : "warn"}`}>
          {translateOr(t, `ci.iceStatus.${pathResult.ice.status}`, pathResult.ice.status)} · {fmtMs(pathResult.ice.elapsedMs)}
        </span>
        {pathResult.ice.status !== "unsupported" && (
          <span className="ci-mono ci-wrap">
            UDP {t("ci.host")} {pathResult.ice.udp.host} / {t("ci.srflx")} {pathResult.ice.udp.srflx} / {t("ci.relay")} {pathResult.ice.udp.relay}
            {" · "}TCP {t("ci.host")} {pathResult.ice.tcp.host} / {t("ci.srflx")} {pathResult.ice.tcp.srflx} / {t("ci.relay")} {pathResult.ice.tcp.relay}
          </span>
        )}
        {pathResult.ice.error && <span className="ci-mono ci-wrap">{sanitize(pathResult.ice.error)}</span>}
      </div>
      <p className="ci-hint">{t("ci.iceGatherNote")}</p>
    </div>
  ) : null;

  return (
    <div className="ci-root" data-testid="connection-intelligence" data-now-tick={nowTick}>
      <header className="ci-header">
        <div className="ci-header-title">
          <div className="ci-title-row">
            <Activity size={18} aria-hidden="true" />
            <h2>{t("ci.title")}</h2>
            <span className={`ci-badge tone-${connected ? "ok" : connection.status === "connecting" ? "warn" : "bad"}`}>
              {connected ? (
                <Wifi size={12} aria-hidden="true" />
              ) : connection.status === "connecting" ? (
                <Signal size={12} aria-hidden="true" />
              ) : (
                <WifiOff size={12} aria-hidden="true" />
              )}
              {translateOr(t, `ci.conn.${connection.status}`, connection.status)}
            </span>
          </div>
          <p className="ci-subtitle">{t("ci.subtitle")}</p>
        </div>
        <div className="ci-header-meta">
          <span className="ci-muted">
            {t("ci.lastUpdated")}: {lastUpdatedText}
          </span>
          <span className="ci-endpoint ci-mono" title={t("ci.endpoint")}>
            <Globe2 size={12} aria-hidden="true" /> {maskedServer}
          </span>
        </div>
      </header>

      {!connected && (
        <div className="ci-banner tone-bad" role="status" data-testid="ci-disconnected-banner">
          <WifiOff size={15} aria-hidden="true" />
          <div>
            <strong>{t("ci.disconnectedTitle")}</strong>
            <span>
              {t("ci.disconnectedBody", {
                time: lastUpdatedText,
              })}
            </span>
          </div>
        </div>
      )}

      <section className="ci-section">
        <div className="ci-section-head">
          <h3>{t("ci.overview")}</h3>
          <span className="ci-muted">{t("ci.overviewHint")}</span>
        </div>
        <div className="ci-overview-grid">
          <div className="ci-card">
            <div className="ci-card-head">
              <span>{t("ci.transportHealth")}</span>
              <span className={`ci-badge tone-${toneForState(transportState.state)}`}>
                {stateLabel(t, transportState.state)}
              </span>
            </div>
            <div className="ci-big">{t("ci.messaging")}</div>
            <div className="ci-metric-line">
              {t("ci.selected")}:{" "}
              <strong>{messagingDecision?.transport ? TRANSPORT_LABEL[messagingDecision.transport] : t("ci.notMeasured")}</strong>
            </div>
            <div className="ci-metric-line">
              {t("ci.preferred")}: <strong>{preferredMessaging ? TRANSPORT_LABEL[preferredMessaging] : t("ci.unavailable")}</strong>
            </div>
            <div className="ci-metric-line">
              {t("ci.fallback")}:{" "}
              {connection.fallbackActive ? (
                <span className="ci-badge tone-warn">{reasonLabel(t, connection.fallbackReason)}</span>
              ) : (
                <span className="ci-muted">{t("ci.none")}</span>
              )}
            </div>
            <p className="ci-hint ci-wrap">{sanitize(transportState.detail)}</p>
          </div>

          <div className="ci-card">
            <div className="ci-card-head">
              <span>{t("ci.appHealth")}</span>
              <span className={`ci-badge tone-${toneForState(appState.state)}`}>
                {stateLabel(t, appState.state)}
              </span>
            </div>
            <div className="ci-big">{translateOr(t, `ci.conn.${connection.status}`, connection.status)}</div>
            <div className="ci-metric-line">
              {t("ci.messaging")}:{" "}
              <strong>{appState.activeMessagingTransport ? TRANSPORT_LABEL[appState.activeMessagingTransport] : t("ci.notMeasured")}</strong>
            </div>
            <div className="ci-metric-line">
              {t("ci.presence")}:{" "}
              <strong>{appState.activePresenceTransport ? TRANSPORT_LABEL[appState.activePresenceTransport] : t("ci.notMeasured")}</strong>
            </div>
            <div className="ci-metric-line">
              {t("ci.latency")}:{" "}
              <strong>{measured ? fmtMs(ping.rttMs, 0) : t("ci.unavailable")}</strong>
            </div>
            <p className="ci-hint">{t("ci.pingHint")}</p>
          </div>

          <div className="ci-card">
            <div className="ci-card-head">
              <span>{t("ci.mediaHealth")}</span>
              <span className={`ci-badge tone-${mediaState.verifiedByRtp ? toneForState(mediaState.state) : mediaState.verifiedByRtp ? "warn" : "muted"}`}>
                {mediaState.verifiedByRtp ? stateLabel(t, mediaState.state) : t("ci.notMeasured")}
              </span>
            </div>
            <div className="ci-big">
              {mediaState.verifiedByRtp ? t("ci.rtpVerified") : t("ci.signalingOnly")}
            </div>
            <div className="ci-metric-line">
              {t("ci.voice")}: <strong>{mediaState.activeVoiceTransport ? TRANSPORT_LABEL[mediaState.activeVoiceTransport] : t("ci.notMeasured")}</strong>
            </div>
            <div className="ci-metric-line">
              {t("ci.screen")}: <strong>{mediaState.activeScreenTransport ? TRANSPORT_LABEL[mediaState.activeScreenTransport] : t("ci.notMeasured")}</strong>
            </div>
            <p className="ci-hint">{t("ci.mediaHealthHint")}</p>
          </div>

          <div className="ci-card">
            <div className="ci-card-head">
              <span>{t("ci.endpoint")}</span>
              <span className="ci-badge tone-muted">{isDesktop ? t("ci.desktop") : t("ci.browser")}</span>
            </div>
            <div className="ci-metric-line ci-wrap">
              <strong className="ci-mono">{maskedServer}</strong>
            </div>
            <div className="ci-metric-line">
              {t("ci.serverVersion")}: <strong>{server?.version?.trim() || t("ci.unavailable")}</strong>
            </div>
            <div className="ci-metric-line">
              {t("ci.appVersion")}: <strong>{appInfo?.version?.trim() || t("ci.unavailable")}</strong>
            </div>
            <div className="ci-metric-line">
              {t("ci.network")}:{" "}
              <strong>{netEvent ? translateOr(t, `ci.networkEvent.${netEvent}`, netEvent) : t("ci.none")}</strong>
            </div>
            <p className="ci-hint">{t("ci.connectionAttempts", { n: fmtNum(connection.attempt) })}</p>
          </div>
        </div>
      </section>

      <section className="ci-section">
        <div className="ci-section-head">
          <h3>{t("ci.transports")}</h3>
          <span className="ci-muted">{t("ci.transportsHint")}</span>
        </div>
        <div className="ci-transport-list">
          {TRANSPORT_ORDER.map((id) => {
            const cap = transportSupport.get(id);
            const supported = cap?.supported ?? false;
            const services = TRANSPORT_SERVICES[id] ?? [];
            return (
              <div className="ci-transport" key={id} data-testid={`ci-transport-${id}`}>
                <div className="ci-transport-head">
                  <span className="ci-transport-name">{TRANSPORT_LABEL[id]}</span>
                  <span className={`ci-badge tone-${supported ? "ok" : "muted"}`}>
                    {transportCapabilityNote(id, supported, cap?.reason)}
                  </span>
                  {id === "http2" && (
                    <span className="ci-hint-inline">{t("ci.http2Note")}</span>
                  )}
                  {id === "http3" && (
                    <span className="ci-hint-inline">{t("ci.http3Note")}</span>
                  )}
                </div>
                {services.length > 0 ? (
                  <div className="ci-health-lines">{services.map((svc) => renderHealthLine(id, svc))}</div>
                ) : (
                  <div className="ci-health-line is-missing">
                    <span className="ci-muted">{t("ci.notMeasured")}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <section className="ci-section">
        <div className="ci-section-head">
          <h3>{t("ci.mediaDiagnostics")}</h3>
          <span className="ci-muted">{t("ci.mediaDiagnosticsHint")}</span>
        </div>
        <div className="ci-signaling-media">
          <div className="ci-card">
            <div className="ci-card-head">
              <span>{t("ci.signaling")}</span>
              <span className={`ci-badge tone-${connected ? "ok" : "bad"}`}>
                {connected ? t("ci.connected") : translateOr(t, `ci.conn.${connection.status}`, connection.status)}
              </span>
            </div>
            <p className="ci-hint">{t("ci.signalingHint")}</p>
            {voice.joined && (
              <div className="ci-metric-line">
                {t("ci.voiceRoom")}: <strong>{voice.roomChannelId ?? t("ci.unavailable")}</strong> ·{" "}
                {voice.muted ? t("ci.muted") : t("ci.unmuted")}
                {voice.screenSharing ? ` · ${t("ci.screenSharing")}` : ""}
              </div>
            )}
          </div>
          <div className="ci-card">
            <div className="ci-card-head">
              <span>{t("ci.mediaVerification")}</span>
              <span className={`ci-badge tone-${mediaState.verifiedByRtp ? toneForState(mediaState.state) : "muted"}`}>
                {mediaState.verifiedByRtp ? t("ci.rtpVerified") : t("ci.notVerified")}
              </span>
            </div>
            <p className="ci-hint">{t("ci.mediaVerificationHint")}</p>
          </div>
        </div>

        {peerIds.length === 0 ? (
          <div className="ci-empty" data-testid="ci-no-voice">
            {voice.joined || voice.joining ? t("ci.noMediaPeersYet") : t("ci.noActiveVoice")}
          </div>
        ) : (
          <div className="ci-peer-list">
            {peerIds.map((peerId) => {
              const m = voicePeers[peerId];
              const enc = voice.peerEncryption?.[peerId];
              const sigState = voice.peerStates?.[peerId];
              return (
                <div className="ci-peer" key={peerId} data-testid={`ci-peer-${peerId}`}>
                  <div className="ci-peer-head">
                    <strong>{t("ci.peer")}</strong>
                    <span className="ci-mono">{sanitize(peerId)}</span>
                    <span className={`ci-badge tone-${m?.mediaVerified ? "ok" : "muted"}`}>
                      {m?.mediaVerified ? t("ci.rtpVerified") : t("ci.notVerified")}
                    </span>
                    {enc && (
                      <span className={`ci-badge tone-${enc.status === "verified" ? "ok" : enc.status === "pending" ? "warn" : "muted"}`}>
                        {enc.status === "verified" ? (
                          <ShieldCheck size={12} aria-hidden="true" />
                        ) : (
                          <ShieldAlert size={12} aria-hidden="true" />
                        )}
                        {translateOr(t, `ci.enc.${enc.status}`, enc.status)}
                      </span>
                    )}
                  </div>
                  {!m ? (
                    <div className="ci-muted">
                      {t("ci.signalingState")}: {sigState ?? t("ci.unavailable")} · {t("ci.mediaMetrics")}: {t("ci.notMeasured")}
                    </div>
                  ) : (
                    <>
                      <div className="ci-kv-grid">
                        <div>
                          <span className="ci-k">{t("ci.signalingState")}</span>
                          <span className="ci-v">
                            {m.connectionState} / {m.iceConnectionState}
                          </span>
                        </div>
                        <div>
                          <span className="ci-k">{t("ci.mediaTransport")}</span>
                          <span className="ci-v">
                            {m.transport ? TRANSPORT_LABEL[m.transport] : t("ci.notMeasured")}
                          </span>
                        </div>
                        <div>
                          <span className="ci-k">{t("ci.selectedPair")}</span>
                          <span className="ci-v ci-mono ci-wrap">
                            {m.selectedPair ? sanitize(m.selectedPair) : t("ci.notMeasured")}
                          </span>
                        </div>
                        <div>
                          <span className="ci-k">{t("ci.candidates")}</span>
                          <span className="ci-v">
                            {m.localCandidateType ?? t("ci.unavailable")} → {m.remoteCandidateType ?? t("ci.unavailable")}
                            {m.candidateProtocol ? ` (${m.candidateProtocol})` : ""}
                          </span>
                        </div>
                        <div>
                          <span className="ci-k">{t("ci.iceGather")}</span>
                          <span className="ci-v">
                            {translateOr(t, `ci.iceStatus.${m.iceGathering}`, m.iceGathering)}
                            {m.iceGatheringMs !== null ? ` · ${fmtMs(m.iceGatheringMs)}` : ""}
                            {m.iceGatherError ? ` · ${sanitize(m.iceGatherError)}` : ""}
                          </span>
                        </div>
                        <div>
                          <span className="ci-k">{t("ci.restarts")}</span>
                          <span className="ci-v">{fmtNum(m.restartCount)}</span>
                        </div>
                        <div>
                          <span className="ci-k">{t("ci.lastRtp")}</span>
                          <span className="ci-v">{m.lastRtpAt ? fmtTimestamp(m.lastRtpAt, lang) : t("ci.notMeasured")}</span>
                        </div>
                        <div>
                          <span className="ci-k">{t("ci.updated")}</span>
                          <span className="ci-v">{fmtTimestamp(m.updatedAt, lang)}</span>
                        </div>
                      </div>
                      <div className="ci-rtp-grid">
                        {(["audio", "video"] as const).map((kind) => {
                          const c = m[kind];
                          return (
                            <div className="ci-rtp" key={kind}>
                              <div className="ci-subhead">{t(`ci.${kind}`)}</div>
                              <div className="ci-health-metrics">
                                <span>{t("ci.bytesSent")}: {fmtBytes(c.bytesSent)}</span>
                                <span>{t("ci.bytesReceived")}: {fmtBytes(c.bytesReceived)}</span>
                                <span>{t("ci.packetsLost")}: {fmtNum(c.packetsLost)}</span>
                                <span>{t("ci.jitter")}: {fmtMs(c.jitterMs, 1)}</span>
                                <span>{t("ci.loss")}: {fmtLoss(c.packetLoss)}</span>
                                <span>
                                  {t("ci.throughput")}:{" "}
                                  {c.throughputKbps === null ? t("ci.unavailable") : t("ci.kbps", { n: fmtNum(c.throughputKbps, 0) })}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                      {enc && (
                        <div className="ci-enc-line ci-muted">
                          {t("ci.encryption")}: {translateOr(t, `ci.enc.${enc.status}`, enc.status)}
                          {enc.dtlsState ? ` · DTLS ${enc.dtlsState}` : ""}
                          {enc.srtpCipher ? ` · SRTP ${sanitize(enc.srtpCipher)}` : ""}
                          {enc.dtlsCipher ? ` · ${sanitize(enc.dtlsCipher)}` : ""}
                          {enc.tlsVersion ? ` · ${sanitize(enc.tlsVersion)}` : ""}
                        </div>
                      )}
                      {m.lastError && (
                        <div className="ci-error-line">
                          <AlertTriangle size={13} aria-hidden="true" /> {sanitize(m.lastError)}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
        <p className="ci-hint">{t("ci.mediaHealthHint")}</p>
      </section>

      <section className="ci-section">
        <div className="ci-section-head">
          <h3>{t("ci.atiDecisions")}</h3>
          <span className="ci-muted">{t("ci.atiDecisionsHint")}</span>
        </div>
        <div className="ci-services">{SERVICES.map((svc) => renderDecision(svc))}</div>
      </section>

      <section className="ci-section">
        <div className="ci-section-head">
          <h3>{t("ci.eventHistory")}</h3>
          <span className="ci-muted">
            {t("ci.eventHistoryHint", { n: fmtNum(events.length) })}
          </span>
        </div>
        <div className="ci-event-filters">
          <label className="ci-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("ci.searchEvents")}
              aria-label={t("ci.searchEvents")}
              data-testid="ci-event-search"
            />
          </label>
          <select
            className="ci-select"
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            aria-label={t("ci.eventCategory")}
          >
            <option value="all">{t("ci.allCategories")}</option>
            {["transport", "websocket", "selection", "network", "media", "diagnostic", "app"].map((c) => (
              <option key={c} value={c}>
                {translateOr(t, `ci.cat.${c}`, c)}
              </option>
            ))}
          </select>
          <select
            className="ci-select"
            value={severity}
            onChange={(e) => setSeverity(e.target.value)}
            aria-label={t("ci.eventSeverity")}
          >
            <option value="all">{t("ci.allSeverities")}</option>
            {["success", "info", "warn", "error"].map((s) => (
              <option key={s} value={s}>
                {translateOr(t, `ci.sev.${s}`, s)}
              </option>
            ))}
          </select>
        </div>
        {filteredEvents.length === 0 ? (
          <div className="ci-empty">{t("ci.noEvents")}</div>
        ) : (
          <ol className="ci-event-list" data-testid="ci-event-list">
            {filteredEvents.map((ev) => {
              const title = eventTitle(t, ev);
              return (
                <li className={`ci-event sev-${ev.severity}`} key={ev.id} data-code={ev.code}>
                  <span className="ci-event-time ci-mono">{fmtTimestamp(ev.at, lang)}</span>
                  <span className={`ci-event-dot sev-${ev.severity}`} aria-hidden="true" />
                  <div className="ci-event-body">
                    <div className="ci-event-title">
                      <span>{title}</span>
                      {ev.repeats > 1 && <span className="ci-badge tone-muted">×{fmtNum(ev.repeats)}</span>}
                      {ev.transport && <span className="ci-chip">{ev.transport}</span>}
                      {ev.service && <span className="ci-chip">{translateOr(t, `ci.service.${ev.service}`, ev.service)}</span>}
                      <span className="ci-chip ci-chip-subtle">
                        {translateOr(t, `ci.cat.${ev.category}`, ev.category)}
                      </span>
                    </div>
                    {title !== ev.message && (
                      <div className="ci-event-message ci-mono ci-wrap">{sanitizeDiagnosticText(ev.message)}</div>
                    )}
                    {ev.detail && <div className="ci-event-detail ci-mono ci-wrap">{sanitizeDiagnosticText(ev.detail)}</div>}
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <section className="ci-section ci-actions-section">
        <div className="ci-section-head">
          <h3>{t("ci.actions")}</h3>
          <span className="ci-muted">{t("ci.actionsHint")}</span>
        </div>
        <div className="ci-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => void runDiagnostics("run")}
            disabled={busy !== null}
            data-testid="ci-run-diagnostics"
          >
            <Activity size={14} aria-hidden="true" />
            {busy === "run" ? t("ci.action.running") : t("ci.action.run")}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void runDiagnostics("paths")}
            disabled={busy !== null}
            data-testid="ci-test-paths"
          >
            <Radio size={14} aria-hidden="true" />
            {busy === "paths" ? t("ci.action.running") : t("ci.action.paths")}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => void handleCopyReport()}
            disabled={busy !== null}
            data-testid="ci-copy-report"
          >
            <ClipboardCopy size={14} aria-hidden="true" />
            {t("ci.action.copy")}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleExportLogs}
            disabled={busy !== null}
            data-testid="ci-export-logs"
          >
            <Download size={14} aria-hidden="true" />
            {t("ci.action.export")}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleRefresh}
            disabled={busy !== null}
            data-testid="ci-refresh"
          >
            <RefreshCw size={14} aria-hidden="true" />
            {t("ci.action.refresh")}
          </button>
        </div>
        {actionNote && (
          <div className="ci-action-note" role="status" data-testid="ci-action-note">
            {actionNote}
          </div>
        )}
        {pathResultNode}
        <div className="ci-privacy">
          <div className="ci-privacy-row">
            <Lock size={14} aria-hidden="true" />
            <span>{t("ci.privacyNote")}</span>
          </div>
          <label className="ci-reveal">
            <input
              type="checkbox"
              checked={revealInExport}
              onChange={(e) => setRevealInExport(e.target.checked)}
              data-testid="ci-reveal-identifiers"
            />
            <span>{t("ci.revealInExport")}</span>
          </label>
          {revealInExport && (
            <div className="ci-warn-line" role="alert">
              <ShieldAlert size={14} aria-hidden="true" />
              {t("ci.revealInExportWarning")}
            </div>
          )}
          <div className="ci-non-destructive">
            <CheckCircle2 size={14} aria-hidden="true" />
            {t("ci.nonDestructiveNote")}
          </div>
          <div className="ci-non-destructive">
            <HelpCircle size={14} aria-hidden="true" />
            {t("ci.noExternalTelemetry")}
          </div>
        </div>
      </section>
    </div>
  );
}
