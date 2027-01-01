import { useStore } from "../lib/store";
import { pingQuality } from "../lib/ping";
import { formatNumber, useT } from "../i18n";

/**
 * Compact Discord-style connection + latency pill.
 * - Connection label reflects the real WebSocket state.
 * - Latency is the measured WebSocket heartbeat RTT (not voice media latency).
 * - Colors: green < 100 ms, yellow 100-200 ms, red > 200 ms, gray unavailable.
 */
export function ConnectionPill() {
  const lang = useStore((s) => s.settings.language);
  const t = useT(lang);
  const connection = useStore((s) => s.connection);
  const ping = useStore((s) => s.ping);

  const online = connection.status === "online";
  const quality = online ? pingQuality(ping.rttMs) : "none";
  const measured = online && ping.status === "ready" && ping.rttMs !== null;
  const msText = measured ? t("ping.ms", { ms: formatNumber(Math.round(ping.rttMs as number), lang) }) : t("ping.unavailable");

  const statusText =
    connection.status === "online"
      ? t("main.connected")
      : connection.status === "connecting"
        ? t("common.connecting")
        : connection.status === "reconnecting"
          ? t("main.reconnectingShort")
          : t("main.connectionLost");

  return (
    <div
      className={`conn-pill conn-pill-${connection.status}`}
      role="status"
      aria-live="polite"
      title={t("ping.tooltip")}
    >
      <span className={`conn-pill-dot q-${quality}`} aria-hidden="true" />
      <span className="conn-pill-status">{statusText}</span>
      <span className={`conn-pill-ping q-${quality}`} aria-label={t("ping.label")}>
        {msText}
      </span>
    </div>
  );
}
