package com.siow.mobile.data

import java.util.Locale
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

/**
 * Adaptive Transport Intelligence (ATI) for the native Android client.
 *
 * Mirrors `src/lib/ati.ts` on the desktop edition: a deterministic,
 * timer-free connection manager driven by callers via `tick()` and
 * `planProbes()`. Health is only ever derived from real observations for a
 * given service + transport pair; successful signaling never makes media
 * (voice/screen) healthy. Media requires verified RTP bytes/packets on a
 * selected ICE candidate pair.
 */

enum class TransportId(val wire: String) {
    WSS("wss"),
    HTTPS("https"),
    HTTP2("http2"),
    HTTP3("http3"),
    WEBRTC_P2P_UDP("webrtc-p2p-udp"),
    WEBRTC_P2P_TCP("webrtc-p2p-tcp"),
    WEBRTC_TURN_UDP("webrtc-turn-udp"),
    WEBRTC_TURN_TCP("webrtc-turn-tcp");

    override fun toString(): String = wire

    companion object {
        fun fromWire(value: String?): TransportId? = values().firstOrNull { it.wire == value?.trim()?.lowercase(Locale.US) }
    }
}

enum class AtiService(val wire: String) {
    MESSAGING("messaging"),
    PRESENCE("presence"),
    FILES("files"),
    VOICE("voice"),
    SCREEN("screen");

    override fun toString(): String = wire

    companion object {
        fun fromWire(value: String?): AtiService? = values().firstOrNull { it.wire == value?.trim()?.lowercase(Locale.US) }
    }
}

enum class FailureKind(val wire: String) {
    NONE("none"),
    DNS("dns"),
    TLS("tls"),
    TCP("tcp"),
    TIMEOUT("timeout"),
    OFFLINE("offline"),
    AUTH("auth"),
    SERVER_STOPPING("server_stopping"),
    HTTP("http"),
    RATE_LIMIT("rate_limit"),
    WS("ws"),
    ICE("ice"),
    UDP_BLOCKED("udp_blocked"),
    RELAY_UNAVAILABLE("relay_unavailable"),
    UNKNOWN("unknown");

    override fun toString(): String = wire

    companion object {
        fun fromWire(value: String?): FailureKind =
            values().firstOrNull { it.wire == value?.trim()?.lowercase(Locale.US) } ?: UNKNOWN
    }
}

enum class MachineState(val wire: String) {
    IDLE("idle"),
    PROBING("probing"),
    ACTIVE("active"),
    DEGRADED("degraded"),
    FAILING("failing"),
    FAILOVER("failover"),
    RECOVERING("recovering"),
    EXHAUSTED("exhausted");

    override fun toString(): String = wire
}

enum class NetworkEvent(val wire: String) {
    WIFI("wifi"),
    CELLULAR("cellular"),
    OFFLINE("offline"),
    ONLINE("online"),
    SLEEP("sleep"),
    RESUME("resume"),
    SERVER_RECOVERY("server_recovery");

    override fun toString(): String = wire
}

data class TransportCapability(
    val id: TransportId,
    val supported: Boolean,
    val reason: String? = null,
    val configured: Boolean? = null,
    val authorized: Boolean? = null,
    val independentlySelectable: Boolean? = null,
)

data class AtiConfig(
    val latencyGoodMs: Double = 120.0,
    val latencyBadMs: Double = 650.0,
    val jitterGoodMs: Double = 20.0,
    val jitterBadMs: Double = 90.0,
    val lossGood: Double = 0.01,
    val lossBad: Double = 0.08,
    val failBelow: Double = 55.0,
    val emergencyBelow: Double = 30.0,
    val recoverAbove: Double = 78.0,
    val degradeSustainMs: Long = 2500L,
    val failoverCooldownMs: Long = 5000L,
    val minimumDwellMs: Long = 1500L,
    val failureCooldownMs: Long = 4000L,
    val retryBaseMs: Long = 1000L,
    val retryMaxMs: Long = 30000L,
    val retryJitter: Double = 0.2,
    val retryBudget: Int = 5,
    val retryBudgetWindowMs: Long = 60000L,
    val probeHealthyMs: Long = 15000L,
    val probeDegradedMs: Long = 5000L,
    val probeStandbyMs: Long = 20000L,
    val sampleWindow: Int = 24,
    val mediaMinBytes: Long = 2000L,
    val minThroughputKbps: Map<AtiService, Double> = mapOf(
        AtiService.MESSAGING to 8.0,
        AtiService.PRESENCE to 4.0,
        AtiService.FILES to 64.0,
        AtiService.VOICE to 24.0,
        AtiService.SCREEN to 180.0,
    ),
    val requireConfirmedRecovery: Boolean = true,
)

val DEFAULT_ATI_CONFIG = AtiConfig()

data class AtiObservation(
    val transport: TransportId,
    val service: AtiService,
    val success: Boolean,
    val failure: FailureKind = FailureKind.NONE,
    val latencyMs: Double? = null,
    val jitterMs: Double? = null,
    val packetLoss: Double? = null,
    val timeout: Boolean = false,
    val throughputKbps: Double? = null,
    val instability: Int = 0,
    val bytes: Long? = null,
    val packets: Long? = null,
    val detail: String? = null,
    val timestamp: Long? = null,
)

data class ObservationSample(
    val at: Long,
    val success: Boolean,
    val latencyMs: Double?,
    val jitterMs: Double?,
    val packetLoss: Double?,
    val timeout: Boolean,
    val throughputKbps: Double?,
    val instability: Int,
    val bytes: Long?,
    val packets: Long?,
    val detail: String?,
    val failure: FailureKind = FailureKind.NONE,
)

data class TransportHealth(
    val transport: TransportId,
    val service: AtiService,
    var supported: Boolean,
    var available: Boolean = false,
    var confirmed: Boolean = false,
    var score: Double = 0.0,
    var quality: String = if (supported) "unknown" else "down",
    var samples: Int = 0,
    var latencyMs: Double? = null,
    var jitterMs: Double? = null,
    var packetLoss: Double = 0.0,
    var timeoutRate: Double = 0.0,
    var failureRate: Double = 0.0,
    var throughputKbps: Double? = null,
    var consecutiveFailures: Int = 0,
    var recentFailures: Int = 0,
    var lastFailure: FailureKind? = if (supported) null else FailureKind.UNKNOWN,
    var lastFailureAt: Long? = null,
    var lastSuccessAt: Long? = null,
    var updatedAt: Long? = null,
    var instability: Int = 0,
    var mediaVerified: Boolean = false,
    var detail: String? = if (supported) null else "unsupported",
)

data class CandidateDiagnostic(
    val transport: TransportId,
    val supported: Boolean,
    val supportedReason: String? = null,
    val available: Boolean,
    val confirmed: Boolean,
    val score: Double,
    val quality: String,
    val latencyMs: Double?,
    val jitterMs: Double?,
    val packetLoss: Double,
    val throughputKbps: Double?,
    val lastFailure: FailureKind?,
)

data class RecoveryDiagnostic(
    val preferred: TransportId? = null,
    val status: String = "not_needed",
    val attempt: Int = 0,
    val nextRetryAt: Long? = null,
    val retryDelayMs: Long? = null,
    val budgetRemaining: Int = 0,
)

data class SelectionDecision(
    val service: AtiService,
    val transport: TransportId? = null,
    val previousTransport: TransportId? = null,
    val state: MachineState = MachineState.IDLE,
    val changed: Boolean = false,
    val reason: String = "not-evaluated",
    val fallbackFrom: TransportId? = null,
    val fallbackReason: String? = null,
    val fallbackActive: Boolean = false,
    val health: Double? = null,
    val confirmed: Boolean = false,
    val degradedSince: Long? = null,
    val candidates: List<CandidateDiagnostic> = emptyList(),
    val recovery: RecoveryDiagnostic = RecoveryDiagnostic(),
    val epoch: Int = 0,
    val updatedAt: Long = 0L,
)

data class ProbeRequest(
    val service: AtiService,
    val transport: TransportId,
    val kind: String,
    val dueAt: Long,
    val priority: Int,
)

data class TransportLevel(val state: String, val detail: String)
data class AppLevel(val state: String, val activeMessagingTransport: TransportId?, val activePresenceTransport: TransportId?)
data class MediaLevel(
    val state: String,
    val activeVoiceTransport: TransportId?,
    val activeScreenTransport: TransportId?,
    val verifiedByRtp: Boolean,
)
data class AtiLevels(val transport: TransportLevel, val app: AppLevel, val media: MediaLevel)
data class TransportSupport(val transport: TransportId, val supported: Boolean, val reason: String?)

data class DiagnosticsSnapshot(
    val epoch: Int,
    val lastNetworkEvent: NetworkEvent?,
    val levels: AtiLevels,
    val transports: List<TransportSupport>,
    val health: Map<String, TransportHealth>,
    val services: Map<AtiService, SelectionDecision>,
    val probePlan: List<ProbeRequest>,
)

data class CapabilityInput(
    val secureEndpoint: Boolean,
    val webrtc: Boolean = true,
    val turnUrls: List<String> = emptyList(),
    val relayAuthorized: Boolean? = null,
    val http2Negotiated: Boolean? = null,
)

val SERVICE_ORDERS: Map<AtiService, List<TransportId>> = mapOf(
    AtiService.MESSAGING to listOf(TransportId.WSS, TransportId.HTTPS),
    AtiService.PRESENCE to listOf(TransportId.WSS, TransportId.HTTPS),
    AtiService.FILES to listOf(TransportId.HTTPS),
    AtiService.VOICE to listOf(
        TransportId.WEBRTC_P2P_UDP,
        TransportId.WEBRTC_P2P_TCP,
        TransportId.WEBRTC_TURN_UDP,
        TransportId.WEBRTC_TURN_TCP,
    ),
    AtiService.SCREEN to listOf(
        TransportId.WEBRTC_P2P_UDP,
        TransportId.WEBRTC_P2P_TCP,
        TransportId.WEBRTC_TURN_UDP,
        TransportId.WEBRTC_TURN_TCP,
    ),
)

val MEDIA_TRANSPORTS: List<TransportId> = listOf(
    TransportId.WEBRTC_P2P_UDP,
    TransportId.WEBRTC_P2P_TCP,
    TransportId.WEBRTC_TURN_UDP,
    TransportId.WEBRTC_TURN_TCP,
)

fun isMediaTransport(t: TransportId?): Boolean = t != null && t in MEDIA_TRANSPORTS

fun buildTransportCapabilities(input: CapabilityInput): Map<TransportId, TransportCapability> {
    val secure = input.secureEndpoint
    val webrtc = input.webrtc
    val turnRegex = Regex("^turns?:", RegexOption.IGNORE_CASE)
    val turnUrls = input.turnUrls.map { it.trim() }.filter { turnRegex.containsMatchIn(it) }
    val turnConfigured = turnUrls.isNotEmpty()
    val turnAuthorized = turnConfigured && input.relayAuthorized != false
    val hasTurnUdp = turnConfigured && turnUrls.any { !Regex("transport=tcp", RegexOption.IGNORE_CASE).containsMatchIn(it) }
    val hasTurnTcp = turnConfigured && turnUrls.any { !Regex("transport=udp", RegexOption.IGNORE_CASE).containsMatchIn(it) }
    val turnReason = when {
        !turnConfigured -> "no-turn-relay-configured"
        !turnAuthorized -> "turn-relay-not-authorized"
        else -> null
    }
    return mapOf(
        TransportId.WSS to TransportCapability(
            TransportId.WSS, secure,
            if (secure) null else "secure-endpoint-unavailable",
            configured = true,
        ),
        TransportId.HTTPS to TransportCapability(
            TransportId.HTTPS, secure,
            if (secure) null else "secure-endpoint-unavailable",
            configured = true,
        ),
        TransportId.HTTP2 to TransportCapability(
            TransportId.HTTP2, false,
            if (input.http2Negotiated == true) "negotiated-by-stack-not-independently-selectable" else "http2-not-supported",
            configured = true, independentlySelectable = false,
        ),
        TransportId.HTTP3 to TransportCapability(TransportId.HTTP3, false, "not-supported-self-hosted", configured = false),
        TransportId.WEBRTC_P2P_UDP to TransportCapability(
            TransportId.WEBRTC_P2P_UDP, webrtc,
            if (webrtc) null else "webrtc-unsupported",
        ),
        TransportId.WEBRTC_P2P_TCP to TransportCapability(
            TransportId.WEBRTC_P2P_TCP, webrtc,
            if (webrtc) null else "webrtc-unsupported",
        ),
        TransportId.WEBRTC_TURN_UDP to TransportCapability(
            TransportId.WEBRTC_TURN_UDP, webrtc && turnAuthorized && hasTurnUdp,
            if (!webrtc) "webrtc-unsupported" else turnReason ?: if (!hasTurnUdp) "turn-udp-not-configured" else null,
            configured = turnAuthorized && hasTurnUdp,
            authorized = turnAuthorized,
        ),
        TransportId.WEBRTC_TURN_TCP to TransportCapability(
            TransportId.WEBRTC_TURN_TCP, webrtc && turnAuthorized && hasTurnTcp,
            if (!webrtc) "webrtc-unsupported" else turnReason ?: if (!hasTurnTcp) "turn-tcp-not-configured" else null,
            configured = turnAuthorized && hasTurnTcp,
            authorized = turnAuthorized,
        ),
    )
}

/** Classify network/API errors into transport-failure categories. */
fun classifyFailure(error: Throwable? = null, status: Int = 0, messageHint: String? = null): FailureKind {
    var name = ""
    var message = messageHint.orEmpty()
    var httpStatus = status
    if (error != null) {
        name = error.javaClass.simpleName
        if (message.isEmpty()) message = error.message.orEmpty()
        if (error is ApiException) httpStatus = error.status
    }
    val hay = "$name $message".lowercase(Locale.US)
    if (httpStatus == 401 || httpStatus == 403 ||
        Regex("unauthori[sz]ed|forbidden|token expired|invalid token").containsMatchIn(hay)
    ) return FailureKind.AUTH
    if (httpStatus == 429) return FailureKind.RATE_LIMIT
    if (httpStatus >= 400) return FailureKind.HTTP
    if (Regex("server[_ ]stopping|server stopping|shutdown").containsMatchIn(hay)) return FailureKind.SERVER_STOPPING
    if (Regex("(^|\\W)dns|enotfound|eai_again|name_not_resolved|unknownhost|unable to resolve host|nodename nor servname|name or service not known")
            .containsMatchIn(hay)
    ) return FailureKind.DNS
    if (Regex("cert|tls|ssl|handshake|self[- ]signed|unknown ca|err_cert|trust anchor").containsMatchIn(hay)) return FailureKind.TLS
    if (Regex("econnrefused|connection[ _]?refused|ehostunreach|econnreset|network is unreachable|socket closed|broken pipe|failed to connect|connect failed|connection reset|connection refused")
            .containsMatchIn(hay)
    ) return FailureKind.TCP
    if (Regex("timeout|timed out|abort|etimedout|deadline exceeded").containsMatchIn(hay)) return FailureKind.TIMEOUT
    if (Regex("offline|networkerror|failed to fetch|load failed|internet connection appears to be offline|no network|airplane")
            .containsMatchIn(hay)
    ) return FailureKind.OFFLINE
    if (Regex("ice|udp.*block|no candidate|consent").containsMatchIn(hay)) return FailureKind.ICE
    if (Regex("turn|relay|701|allocation").containsMatchIn(hay)) return FailureKind.RELAY_UNAVAILABLE
    if (Regex("websocket|socket|ws ").containsMatchIn(hay)) return FailureKind.WS
    return FailureKind.UNKNOWN
}

private fun finiteOrNull(v: Double?): Double? = if (v != null && v.isFinite()) v else null

private fun emptyHealth(service: AtiService, transport: TransportId, supported: Boolean): TransportHealth =
    TransportHealth(
        transport = transport,
        service = service,
        supported = supported,
        quality = if (supported) "unknown" else "down",
        lastFailure = if (supported) null else FailureKind.UNKNOWN,
        detail = if (supported) null else "unsupported",
    )

data class ServiceHistoryEntry(val at: Long, val from: TransportId?, val to: TransportId?, val reason: String)

private class InternalService(
    val order: List<TransportId>,
    var decision: SelectionDecision,
    var degradedSince: Long? = null,
    var fallbackSince: Long? = null,
    var lastFailoverAt: Long? = null,
    var recoveryAttempt: Int = 0,
    var nextRetryAt: Long? = null,
    var lastRetryDelayMs: Long? = null,
    var budgetWindowStart: Long,
    var budgetUsed: Int = 0,
    var lastProbeAt: MutableMap<TransportId, Long> = HashMap(),
    val history: ArrayList<ServiceHistoryEntry> = ArrayList(),
)

class AdaptiveTransportManager(
    userConfig: AtiConfig? = null,
    capabilities: Map<TransportId, TransportCapability>? = null,
    capabilityInput: CapabilityInput = CapabilityInput(secureEndpoint = true, webrtc = true),
    private val nowFn: () -> Long = { System.currentTimeMillis() },
    private val randomFn: () -> Double = { Math.random() },
) {
    val config: AtiConfig = userConfig ?: DEFAULT_ATI_CONFIG
    private var capabilities: Map<TransportId, TransportCapability>
    private val health = HashMap<String, TransportHealth>()
    private val samples = HashMap<String, MutableList<ObservationSample>>()
    private val services = HashMap<AtiService, InternalService>()
    private var epoch = 0
    private var lastNetworkEvent: NetworkEvent? = null
    private val selectionListeners = ArrayList<(SelectionDecision) -> Unit>()

    init {
        val defaults = buildTransportCapabilities(capabilityInput)
        val merged = defaults.toMutableMap()
        if (capabilities != null) {
            for ((id, cap) in capabilities) merged[id] = cap.copy(id = id)
        }
        this.capabilities = merged
        val now = nowFn()
        for (service in AtiService.values()) {
            val order = SERVICE_ORDERS[service] ?: emptyList()
            services[service] = InternalService(
                order = order,
                decision = SelectionDecision(service = service, epoch = epoch, updatedAt = now),
                budgetWindowStart = now,
            )
        }
        for (service in AtiService.values()) select(service, now)
    }

    @Synchronized
    fun onSelectionChange(listener: (SelectionDecision) -> Unit): () -> Unit {
        selectionListeners.add(listener)
        return { synchronized(this) { selectionListeners.remove(listener) } }
    }

    @Synchronized
    fun getCapability(transport: TransportId): TransportCapability? = capabilities[transport]

    @Synchronized
    fun getCapabilities(): List<TransportCapability> = capabilities.values.toList()

    @Synchronized
    fun updateCapabilities(input: CapabilityInput) {
        val next = buildTransportCapabilities(input)
        val now = nowFn()
        capabilities = next
        for ((key, h) in health) {
            val cap = next[h.transport] ?: continue
            if (!cap.supported) {
                h.supported = false
                h.available = false
                h.confirmed = false
                h.mediaVerified = false
                h.quality = "down"
                h.lastFailure = FailureKind.UNKNOWN
                h.detail = cap.reason ?: "unsupported"
            } else if (!h.supported) {
                // Capability restored (e.g. TURN configured/authorized later):
                // clear synthetic unsupported state and rebuild from any real
                // observations retained for this transport.
                restoreSupportedHealth(h, samples[key] ?: emptyList())
            }
        }
        for (service in AtiService.values()) select(service, now)
    }

    private fun restoreSupportedHealth(h: TransportHealth, list: List<ObservationSample>) {
        if (list.isEmpty()) {
            val fresh = emptyHealth(h.service, h.transport, true)
            h.supported = fresh.supported
            h.available = fresh.available
            h.confirmed = fresh.confirmed
            h.score = fresh.score
            h.quality = fresh.quality
            h.samples = fresh.samples
            h.latencyMs = fresh.latencyMs
            h.jitterMs = fresh.jitterMs
            h.packetLoss = fresh.packetLoss
            h.timeoutRate = fresh.timeoutRate
            h.failureRate = fresh.failureRate
            h.throughputKbps = fresh.throughputKbps
            h.consecutiveFailures = fresh.consecutiveFailures
            h.recentFailures = fresh.recentFailures
            h.lastFailure = fresh.lastFailure
            h.lastFailureAt = fresh.lastFailureAt
            h.lastSuccessAt = fresh.lastSuccessAt
            h.updatedAt = fresh.updatedAt
            h.instability = fresh.instability
            h.mediaVerified = fresh.mediaVerified
            h.detail = fresh.detail
            return
        }
        h.supported = true
        h.samples = list.size
        val latest = list[list.size - 1]
        h.updatedAt = latest.at
        var latencySum = 0.0; var latencyN = 0
        var jitterSum = 0.0; var jitterN = 0
        var lossSum = 0.0; var lossN = 0
        var tputSum = 0.0; var tputN = 0
        var timeoutN = 0; var failN = 0
        var instability = 0
        var bytes = 0L; var packets = 0L
        var lastSuccessAt: Long? = null
        var lastFailureAt: Long? = null
        var lastDetail: String? = null
        for (s in list) {
            s.latencyMs?.let { latencySum += it; latencyN += 1 }
            s.jitterMs?.let { jitterSum += it; jitterN += 1 }
            s.packetLoss?.let { lossSum += it; lossN += 1 }
            s.throughputKbps?.let { tputSum += it; tputN += 1 }
            if (s.timeout) timeoutN += 1
            if (s.success) {
                lastSuccessAt = s.at
            } else {
                failN += 1
                lastFailureAt = s.at
            }
            instability += s.instability
            bytes += s.bytes ?: 0L
            packets += s.packets ?: 0L
            if (!s.detail.isNullOrEmpty()) lastDetail = s.detail
        }
        h.latencyMs = if (latencyN > 0) rounded1(latencySum / latencyN) else null
        h.jitterMs = if (jitterN > 0) rounded1(jitterSum / jitterN) else null
        h.packetLoss = if (lossN > 0) rounded3(lossSum / lossN) else 0.0
        h.throughputKbps = if (tputN > 0) (tputSum / tputN).roundToInt().toDouble() else null
        h.timeoutRate = round2(timeoutN.toDouble() / max(1, list.size))
        h.failureRate = round2(failN.toDouble() / max(1, list.size))
        h.recentFailures = failN
        h.instability = instability
        h.detail = lastDetail
        if (latest.success) {
            h.mediaVerified = if (isMediaTransport(h.transport)) bytes > 0L && packets > 0L else false
            h.consecutiveFailures = 0
            h.available = true
            h.confirmed = true
            h.lastSuccessAt = lastSuccessAt
            h.lastFailure = null
            h.lastFailureAt = lastFailureAt
            h.score = scoreHealth(h, latest, config, h.service)
        } else {
            var trailingFailures = 0
            var i = list.size - 1
            while (i >= 0 && !list[i].success) {
                trailingFailures += 1
                i -= 1
            }
            h.consecutiveFailures = trailingFailures
            h.lastFailure = when {
                latest.failure != FailureKind.NONE -> latest.failure
                latest.timeout -> FailureKind.TIMEOUT
                else -> FailureKind.UNKNOWN
            }
            h.lastFailureAt = latest.at
            h.lastSuccessAt = lastSuccessAt
            h.confirmed = false
            h.available = false
            h.score = 0.0
            h.mediaVerified = false
            if (trailingFailures == 1) h.recentFailures = max(h.recentFailures, 1)
        }
        h.quality = qualityFor(h)
    }

    private fun key(service: AtiService, transport: TransportId): String = "${service.wire}:${transport.wire}"

    private fun ensureHealth(service: AtiService, transport: TransportId): TransportHealth {
        val k = key(service, transport)
        return health.getOrPut(k) {
            emptyHealth(service, transport, capabilities[transport]?.supported == true)
        }
    }

    @Synchronized
    fun getHealth(service: AtiService, transport: TransportId): TransportHealth = ensureHealth(service, transport)

    private fun scoreHealth(h: TransportHealth, obs: ObservationSample, cfg: AtiConfig, service: AtiService): Double {
        var penalty = 0.0
        val latency = obs.latencyMs
        val jitter = obs.jitterMs
        val loss = obs.packetLoss
        if (latency != null) {
            if (latency > cfg.latencyBadMs) penalty += 32 + min(18.0, (latency - cfg.latencyBadMs) / 100.0)
            else if (latency > cfg.latencyGoodMs) {
                penalty += 30 * (latency - cfg.latencyGoodMs) / max(1.0, cfg.latencyBadMs - cfg.latencyGoodMs)
            }
        }
        if (jitter != null) {
            if (jitter > cfg.jitterBadMs) penalty += 16 + min(8.0, (jitter - cfg.jitterBadMs) / 20.0)
            else if (jitter > cfg.jitterGoodMs) {
                penalty += 14 * (jitter - cfg.jitterGoodMs) / max(1.0, cfg.jitterBadMs - cfg.jitterGoodMs)
            }
        }
        if (loss != null) {
            if (loss >= cfg.lossBad) penalty += 30 + min(20.0, (loss - cfg.lossBad) * 100)
            else if (loss > cfg.lossGood) {
                penalty += 28 * (loss - cfg.lossGood) / max(0.0001, cfg.lossBad - cfg.lossGood)
            }
        }
        if (obs.timeout) penalty += 26
        val minTput = cfg.minThroughputKbps[service] ?: 0.0
        if (obs.throughputKbps != null && minTput > 0) {
            val tp = obs.throughputKbps
            if (tp <= 0) penalty += 45
            else if (tp < minTput) {
                val ratio = tp / minTput
                penalty += 30 * (1 - ratio)
                if (ratio < 0.5) penalty += 20
            }
        }
        if (obs.instability > 0) penalty += min(24.0, 10.0 * obs.instability)
        penalty += min(32.0, h.consecutiveFailures * 9.0)
        if (h.recentFailures > 0) penalty += min(20.0, h.recentFailures * 3.0)
        if (h.samples < 2 && !h.confirmed) penalty += 4
        return max(0.0, min(100.0, 100.0 - penalty))
    }

    @Synchronized
    fun record(obs: AtiObservation, nowInput: Long? = null): SelectionDecision? {
        val now = nowInput ?: obs.timestamp ?: nowFn()
        val cap = capabilities[obs.transport] ?: return null
        if (!cap.supported) {
            val h = ensureHealth(obs.service, obs.transport)
            h.supported = false
            h.available = false
            h.confirmed = false
            h.score = 0.0
            h.quality = "down"
            h.detail = cap.reason ?: "unsupported"
            return select(obs.service, now)
        }
        val h = ensureHealth(obs.service, obs.transport)
        val sample = ObservationSample(
            at = now,
            success = obs.success,
            latencyMs = finiteOrNull(obs.latencyMs),
            jitterMs = finiteOrNull(obs.jitterMs),
            packetLoss = finiteOrNull(obs.packetLoss),
            timeout = obs.timeout,
            throughputKbps = finiteOrNull(obs.throughputKbps),
            instability = max(0, obs.instability),
            bytes = obs.bytes,
            packets = obs.packets,
            detail = obs.detail?.take(300),
            failure = if (obs.success) FailureKind.NONE else if (obs.failure != FailureKind.NONE) obs.failure else if (obs.timeout) FailureKind.TIMEOUT else FailureKind.UNKNOWN,
        )
        val k = key(obs.service, obs.transport)
        val list = samples.getOrPut(k) { ArrayList() }
        list.add(sample)
        while (list.size > config.sampleWindow) list.removeAt(0)

        h.samples = list.size
        h.updatedAt = now
        val media = isMediaTransport(obs.transport)
        if (!sample.detail.isNullOrEmpty()) h.detail = sample.detail

        var latencySum = 0.0; var latencyN = 0
        var jitterSum = 0.0; var jitterN = 0
        var lossSum = 0.0; var lossN = 0
        var tputSum = 0.0; var tputN = 0
        var timeoutN = 0; var failN = 0
        var instability = 0
        var bytes = 0L; var packets = 0L
        for (s in list) {
            s.latencyMs?.let { latencySum += it; latencyN += 1 }
            s.jitterMs?.let { jitterSum += it; jitterN += 1 }
            s.packetLoss?.let { lossSum += it; lossN += 1 }
            s.throughputKbps?.let { tputSum += it; tputN += 1 }
            if (s.timeout) timeoutN += 1
            if (!s.success) failN += 1
            instability += s.instability
            bytes += s.bytes ?: 0L
            packets += s.packets ?: 0L
        }
        h.latencyMs = if (latencyN > 0) rounded1(latencySum / latencyN) else null
        h.jitterMs = if (jitterN > 0) rounded1(jitterSum / jitterN) else null
        h.packetLoss = if (lossN > 0) rounded3(lossSum / lossN) else 0.0
        h.throughputKbps = if (tputN > 0) (tputSum / tputN).roundToInt().toDouble() else null
        h.timeoutRate = round2(timeoutN.toDouble() / max(1, list.size))
        h.failureRate = round2(failN.toDouble() / max(1, list.size))
        h.recentFailures = failN
        h.instability = instability

        if (obs.success) {
            // Real RTP evidence requires both byte and packet counters.
            h.mediaVerified = if (media) bytes > 0L && packets > 0L else false
            h.consecutiveFailures = 0
            h.available = true
            h.confirmed = true
            h.lastSuccessAt = now
            h.lastFailure = null
            h.score = scoreHealth(h, sample, config, obs.service)
        } else {
            h.consecutiveFailures += 1
            h.lastFailure = if (obs.failure != FailureKind.NONE) obs.failure else if (sample.timeout) FailureKind.TIMEOUT else FailureKind.UNKNOWN
            h.lastFailureAt = now
            h.confirmed = false
            h.available = false
            h.score = 0.0
            h.mediaVerified = false
            if (h.consecutiveFailures == 1) h.recentFailures = max(h.recentFailures, 1)
        }
        h.quality = qualityFor(h)
        return select(obs.service, now)
    }

    private fun rounded1(v: Double): Double = (v * 10).roundToInt() / 10.0
    private fun rounded3(v: Double): Double = (v * 1000).roundToInt() / 1000.0
    private fun round2(v: Double): Double = (v * 100).roundToInt() / 100.0

    private fun qualityFor(h: TransportHealth): String {
        if (!h.supported) return "down"
        if (!h.available) return if (h.samples > 0) "down" else "unknown"
        if (h.samples == 0) return "unknown"
        if (h.score >= 75) return "good"
        if (h.score >= config.failBelow) return "fair"
        return "poor"
    }

    private fun isViable(service: AtiService, transport: TransportId): Boolean {
        val cap = capabilities[transport] ?: return false
        if (!cap.supported) return false
        val h = ensureHealth(service, transport)
        if (!h.available || (!h.confirmed && config.requireConfirmedRecovery)) return false
        if (h.score < config.failBelow) return false
        if (isMediaTransport(transport) && !h.mediaVerified) return false
        return true
    }

    private fun candidateList(service: AtiService, order: List<TransportId>): List<CandidateDiagnostic> =
        order.map { t ->
            val cap = capabilities[t]
            val h = ensureHealth(service, t)
            CandidateDiagnostic(
                transport = t,
                supported = cap?.supported == true,
                supportedReason = cap?.reason,
                available = h.available,
                confirmed = h.confirmed,
                score = h.score,
                quality = h.quality,
                latencyMs = h.latencyMs,
                jitterMs = h.jitterMs,
                packetLoss = h.packetLoss,
                throughputKbps = h.throughputKbps,
                lastFailure = h.lastFailure,
            )
        }

    private fun preferredFor(svc: InternalService): TransportId? =
        svc.order.firstOrNull { capabilities[it]?.supported == true }

    private fun remainingBudget(svc: InternalService, now: Long): Int {
        if (now - svc.budgetWindowStart >= config.retryBudgetWindowMs) {
            svc.budgetWindowStart = now
            svc.budgetUsed = 0
        }
        return max(0, config.retryBudget - svc.budgetUsed)
    }

    private fun recoveryFor(svc: InternalService, now: Long): RecoveryDiagnostic {
        val preferred = preferredFor(svc)
        val d = svc.decision
        if (preferred == null || d.transport == preferred || !d.fallbackActive) {
            return RecoveryDiagnostic(
                preferred = preferred,
                status = "not_needed",
                attempt = 0,
                nextRetryAt = null,
                retryDelayMs = null,
                budgetRemaining = remainingBudget(svc, now),
            )
        }
        if (remainingBudget(svc, now) <= 0 && svc.nextRetryAt != null && now < svc.nextRetryAt!!) {
            return RecoveryDiagnostic(
                preferred = preferred,
                status = "budget_exhausted",
                attempt = svc.recoveryAttempt,
                nextRetryAt = svc.nextRetryAt,
                retryDelayMs = svc.lastRetryDelayMs,
                budgetRemaining = 0,
            )
        }
        return RecoveryDiagnostic(
            preferred = preferred,
            status = if (svc.nextRetryAt != null && now < svc.nextRetryAt!!) "waiting" else "retrying",
            attempt = svc.recoveryAttempt,
            nextRetryAt = svc.nextRetryAt,
            retryDelayMs = svc.lastRetryDelayMs,
            budgetRemaining = remainingBudget(svc, now),
        )
    }

    private fun computeRetryDelay(attempt: Int): Long {
        val exp = config.retryBaseMs * 2.0.pow(max(0, attempt - 1))
        val base = min(config.retryMaxMs.toDouble(), exp)
        val jitter = base * config.retryJitter * (randomFn() * 2 - 1)
        return max(0L, (base + jitter).roundToInt().toLong())
    }

    private fun setDecision(svc: InternalService, next: SelectionDecision, now: Long): SelectionDecision {
        val prev = svc.decision
        val changed = next.transport != prev.transport
        var merged = next.copy(
            previousTransport = if (changed) prev.transport else prev.previousTransport,
            changed = changed,
            epoch = epoch,
            updatedAt = now,
            degradedSince = svc.degradedSince,
        )
        if (changed) {
            svc.history.add(ServiceHistoryEntry(now, prev.transport, merged.transport, merged.reason))
            while (svc.history.size > 12) svc.history.removeAt(0)
        }
        merged = merged.copy(candidates = candidateList(merged.service, svc.order))
        svc.decision = merged
        merged = merged.copy(recovery = recoveryFor(svc, now))
        svc.decision = merged
        if (changed) {
            for (l in selectionListeners.toList()) {
                try {
                    l(merged)
                } catch (_: Throwable) {
                    // diagnostics listeners must never break transport handling
                }
            }
        }
        return merged
    }

    private fun transitionName(svc: InternalService, active: TransportId, now: Long): MachineState {
        val pref = preferredFor(svc) ?: active
        val h = ensureHealth(svc.decision.service, active)
        if (svc.decision.fallbackActive) {
            return if (svc.recoveryAttempt > 0) MachineState.RECOVERING else MachineState.FAILOVER
        }
        if (!h.available) return if (h.samples > 0) MachineState.FAILING else MachineState.PROBING
        if (!h.confirmed) return MachineState.PROBING
        if (h.score < config.failBelow) return if (svc.degradedSince != null) MachineState.DEGRADED else MachineState.PROBING
        if (active != pref && h.score < config.recoverAbove) return MachineState.RECOVERING
        return MachineState.ACTIVE
    }

    @Synchronized
    fun select(service: AtiService, nowInput: Long? = null): SelectionDecision {
        val now = nowInput ?: nowFn()
        val svc = services[service] ?: throw IllegalArgumentException("unknown service ${service.wire}")
        val prev = svc.decision
        val order = svc.order
        val supportedOrder = order.filter { capabilities[it]?.supported == true }
        val preferred = supportedOrder.firstOrNull()

        if (supportedOrder.isEmpty()) {
            svc.degradedSince = null
            return setDecision(
                svc,
                prev.copy(
                    transport = null,
                    fallbackActive = false,
                    fallbackFrom = null,
                    fallbackReason = "no-supported-transport",
                    state = MachineState.EXHAUSTED,
                    reason = "no-supported-transport",
                ),
                now,
            )
        }

        var active: TransportId? = if (prev.transport != null && prev.transport in supportedOrder) prev.transport else preferred

        // 1) Active transport hard-failed or unusable.
        var activeHealth: TransportHealth? = active?.let { ensureHealth(service, it) }
        if (active != null && activeHealth != null && (!activeHealth.available || (isMediaTransport(active) && !activeHealth.mediaVerified))) {
            if (activeHealth.samples > 0) {
                svc.degradedSince = null
                val alt = supportedOrder.firstOrNull { it != active && isViable(service, it) }
                if (alt != null) {
                    val wasPreferred = active == preferred
                    val fallbackFrom = if (wasPreferred) active else prev.fallbackFrom ?: preferred
                    val fallbackReason = activeHealth.lastFailure?.wire ?: "unreachable"
                    if (svc.lastFailoverAt == null || active == preferred) svc.lastFailoverAt = now
                    if (svc.fallbackSince == null) svc.fallbackSince = now
                    if (prev.transport != alt) {
                        svc.recoveryAttempt = 0
                        svc.nextRetryAt = null
                        val delayFirst = computeRetryDelay(1)
                        svc.lastRetryDelayMs = delayFirst
                        svc.nextRetryAt = now + max(config.failoverCooldownMs, delayFirst)
                    }
                    val altHealth = ensureHealth(service, alt)
                    return setDecision(
                        svc,
                        prev.copy(
                            transport = alt,
                            state = MachineState.FAILOVER,
                            reason = "failover:$fallbackReason",
                            fallbackActive = true,
                            fallbackFrom = fallbackFrom,
                            fallbackReason = fallbackReason,
                            health = altHealth.score,
                            confirmed = altHealth.confirmed,
                        ),
                        now,
                    )
                }
                val anyReachable = supportedOrder.any { it != active && isViable(service, it) }
                if (!anyReachable && !activeHealth.available) {
                    val keepProbing = active == preferred && activeHealth.consecutiveFailures <= 1
                    if (!keepProbing) {
                        val fallbackReason = activeHealth.lastFailure?.wire ?: "unreachable"
                        return setDecision(
                            svc,
                            prev.copy(
                                transport = null,
                                state = MachineState.EXHAUSTED,
                                reason = "no-viable-transport:$fallbackReason",
                                fallbackFrom = preferred,
                                fallbackReason = fallbackReason,
                                fallbackActive = false,
                                health = activeHealth.score,
                                confirmed = false,
                            ),
                            now,
                        )
                    }
                }
            }
        }

        // 2) Active transport is available but soft-degraded.
        activeHealth = active?.let { ensureHealth(service, it) }
        if (active != null && activeHealth != null && activeHealth.available) {
            if (activeHealth.score < config.failBelow) {
                if (svc.degradedSince == null) svc.degradedSince = now
                val sustained = now - svc.degradedSince!! >= config.degradeSustainMs
                val emergency = activeHealth.score < config.emergencyBelow || activeHealth.timeoutRate >= 0.5
                // If preferred is already eligible for recovery, let the recovery
                // branch below enforce cooldown/dwell and recoverAbove.
                val prefHealth = if (preferred != null && active != preferred) ensureHealth(service, preferred) else null
                val preferredRecoverable = active != preferred && preferred != null && prefHealth != null &&
                    isViable(service, preferred) && prefHealth.score >= config.recoverAbove &&
                    (svc.lastFailoverAt == null || now - svc.lastFailoverAt!! >= config.failoverCooldownMs) &&
                    (svc.fallbackSince == null || now - svc.fallbackSince!! >= config.minimumDwellMs)
                if (preferredRecoverable) {
                    // Fall through to step 3 recovery.
                } else if (sustained || emergency) {
                    // A degraded fallback (e.g. direct TCP) may fail over to
                    // another viable candidate (e.g. TURN); exclude preferred
                    // because it must satisfy full recovery hysteresis above.
                    val alt = supportedOrder.firstOrNull { it != active && it != preferred && isViable(service, it) }
                    if (alt != null) {
                        if (svc.lastFailoverAt == null) svc.lastFailoverAt = now
                        if (svc.fallbackSince == null) svc.fallbackSince = now
                        svc.recoveryAttempt = 0
                        val d = computeRetryDelay(1)
                        svc.lastRetryDelayMs = d
                        svc.nextRetryAt = now + max(config.failoverCooldownMs, d)
                        val altHealth = ensureHealth(service, alt)
                        return setDecision(
                            svc,
                            prev.copy(
                                transport = alt,
                                state = MachineState.FAILOVER,
                                reason = "degraded:failover",
                                fallbackFrom = preferred,
                                fallbackReason = "degraded",
                                fallbackActive = true,
                                health = altHealth.score,
                                confirmed = altHealth.confirmed,
                            ),
                            now,
                        )
                    }
                }
                if (!preferredRecoverable) {
                    return setDecision(
                        svc,
                        prev.copy(
                            transport = active,
                            state = transitionName(svc, active, now),
                            reason = "degraded:" + if (activeHealth.score < config.emergencyBelow) "severe" else "soft",
                            health = activeHealth.score,
                            confirmed = activeHealth.confirmed,
                            degradedSince = svc.degradedSince,
                        ),
                        now,
                    )
                }
            }
            svc.degradedSince = null
        }

        // 3) Recovery back to the preferred transport.
        if (active != null && active != preferred && preferred != null) {
            val prefHealth = ensureHealth(service, preferred)
            val prefViable = isViable(service, preferred) && prefHealth.score >= config.recoverAbove
            val cooldownOk = svc.lastFailoverAt == null || now - svc.lastFailoverAt!! >= config.failoverCooldownMs
            val dwellOk = svc.fallbackSince == null || now - svc.fallbackSince!! >= config.minimumDwellMs
            if (prefViable && cooldownOk && dwellOk) {
                svc.recoveryAttempt = 0
                svc.nextRetryAt = null
                svc.fallbackSince = null
                return setDecision(
                    svc,
                    prev.copy(
                        transport = preferred,
                        state = MachineState.ACTIVE,
                        reason = "recovered:preferred",
                        fallbackFrom = null,
                        fallbackReason = null,
                        fallbackActive = false,
                        health = prefHealth.score,
                        confirmed = prefHealth.confirmed,
                    ),
                    now,
                )
            }
            if (!prefViable && svc.nextRetryAt == null) {
                svc.recoveryAttempt = max(1, svc.recoveryAttempt)
                val d = computeRetryDelay(svc.recoveryAttempt)
                svc.lastRetryDelayMs = d
                svc.nextRetryAt = now + d
            }
            val activeNowHealth = ensureHealth(service, active)
            return setDecision(
                svc,
                prev.copy(
                    transport = active,
                    state = if (prefViable || svc.recoveryAttempt > 0) MachineState.RECOVERING else MachineState.FAILOVER,
                    reason = if (prefViable) "recovery:cooldown" else "fallback:active",
                    fallbackActive = true,
                    fallbackFrom = prev.fallbackFrom ?: preferred,
                    fallbackReason = prev.fallbackReason,
                    health = activeNowHealth.score,
                    confirmed = activeNowHealth.confirmed,
                ),
                now,
            )
        }

        // 4) No active transport or active on preferred but not confirmed yet.
        if (active != null) {
            val h = ensureHealth(service, active)
            val viablePreferred = isViable(service, active)
            val keepRecovered = viablePreferred && active == preferred &&
                prev.transport == active && prev.reason == "recovered:preferred" && prev.state == MachineState.ACTIVE
            return setDecision(
                svc,
                prev.copy(
                    transport = active,
                    state = transitionName(svc, active, now),
                    reason = when {
                        h.samples == 0 -> "probing:initial"
                        viablePreferred -> if (keepRecovered) "recovered:preferred" else "active:healthy"
                        else -> "waiting:${h.lastFailure?.wire ?: "unknown"}"
                    },
                    fallbackFrom = prev.fallbackFrom,
                    fallbackReason = prev.fallbackReason,
                    fallbackActive = prev.fallbackActive && active != preferred,
                    health = if (h.samples > 0) h.score else null,
                    confirmed = h.confirmed,
                ),
                now,
            )
        }
        return setDecision(
            svc,
            prev.copy(transport = null, state = MachineState.EXHAUSTED, reason = "no-supported-transport"),
            now,
        )
    }

    @Synchronized
    fun tick(nowInput: Long? = null): Pair<List<SelectionDecision>, List<ProbeRequest>> {
        val now = nowInput ?: nowFn()
        val decisions = ArrayList<SelectionDecision>()
        for (service in AtiService.values()) {
            val svc = services[service]!!
            val prev = svc.decision
            val next = select(service, now)
            if (!next.changed && (prev.recovery.status != next.recovery.status || prev.recovery.nextRetryAt != next.recovery.nextRetryAt)) {
                svc.decision = next
            }
            decisions.add(next)
        }
        return decisions to planProbes(now)
    }

    @Synchronized
    fun planProbes(nowInput: Long? = null): List<ProbeRequest> {
        val now = nowInput ?: nowFn()
        val reqs = ArrayList<ProbeRequest>()
        for (service in AtiService.values()) {
            val svc = services[service]!!
            val d = svc.decision
            val preferred = preferredFor(svc)
            val active = d.transport
            if (active != null && capabilities[active]?.supported == true) {
                val h = ensureHealth(service, active)
                val interval = when {
                    !h.available -> min(config.probeDegradedMs, 5000L)
                    h.score < config.failBelow -> config.probeDegradedMs
                    else -> config.probeHealthyMs
                }
                val last = svc.lastProbeAt[active] ?: 0L
                val dueAt = if (last == 0L) now else last + interval
                if (dueAt <= now) {
                    reqs.add(
                        ProbeRequest(
                            service = service,
                            transport = active,
                            kind = when {
                                d.fallbackActive && active == preferred -> "confirm"
                                h.available -> "active_health"
                                else -> "standby"
                            },
                            dueAt = now,
                            priority = if (d.fallbackActive) 1 else 2,
                        )
                    )
                }
            }
            if (d.fallbackActive && preferred != null && preferred != active) {
                val budget = remainingBudget(svc, now)
                if (budget > 0 && (svc.nextRetryAt == null || now >= svc.nextRetryAt!!)) {
                    reqs.add(ProbeRequest(service, preferred, "preferred_recovery", now, 0))
                }
            } else if (active == null && preferred != null && capabilities[preferred]?.supported == true) {
                reqs.add(ProbeRequest(service, preferred, "standby", now, 1))
            }
        }
        reqs.sortBy { it.priority }
        val seen = HashSet<String>()
        val out = ArrayList<ProbeRequest>()
        for (r in reqs) {
            val k = "${r.service.wire}:${r.transport.wire}"
            if (seen.add(k)) {
                out.add(r)
                if (out.size >= 8) break
            }
        }
        return out
    }

    @Synchronized
    fun markProbe(req: ProbeRequest, nowInput: Long? = null) {
        val now = nowInput ?: nowFn()
        val svc = services[req.service] ?: return
        svc.lastProbeAt[req.transport] = now
        if (req.kind == "preferred_recovery") {
            val budget = remainingBudget(svc, now)
            if (budget <= 0) {
                svc.nextRetryAt = now + config.retryBudgetWindowMs
                return
            }
            svc.budgetUsed += 1
            svc.recoveryAttempt += 1
            val d = computeRetryDelay(svc.recoveryAttempt)
            svc.lastRetryDelayMs = d
            val left = remainingBudget(svc, now)
            svc.nextRetryAt = if (left > 0) now + d else now + max(
                d,
                config.retryBudgetWindowMs - (now - svc.budgetWindowStart),
            )
            select(req.service, now)
        }
    }

    @Synchronized
    fun noteNetworkEvent(event: NetworkEvent, nowInput: Long? = null): List<SelectionDecision> {
        val now = nowInput ?: nowFn()
        epoch += 1
        lastNetworkEvent = event
        when (event) {
            NetworkEvent.OFFLINE -> {
                for (h in health.values) {
                    h.available = false
                    h.confirmed = false
                    h.mediaVerified = false
                    h.quality = "down"
                    h.detail = "network-offline"
                    h.score = 0.0
                }
                for (svc in services.values) {
                    svc.degradedSince = null
                    svc.fallbackSince = null
                    svc.nextRetryAt = null
                    svc.lastProbeAt.clear()
                }
            }
            NetworkEvent.WIFI, NetworkEvent.CELLULAR, NetworkEvent.ONLINE, NetworkEvent.RESUME -> {
                for (h in health.values) {
                    h.confirmed = false
                    h.mediaVerified = false
                    h.detail = "awaiting-confirmation:${event.wire}"
                }
                for (svc in services.values) {
                    svc.lastProbeAt.clear()
                    if (svc.decision.fallbackActive) svc.nextRetryAt = now
                }
            }
            NetworkEvent.SLEEP -> {
                for (h in health.values) {
                    h.confirmed = false
                    h.mediaVerified = false
                    h.detail = "suspended"
                }
            }
            NetworkEvent.SERVER_RECOVERY -> {
                for (t in listOf(TransportId.WSS, TransportId.HTTPS)) {
                    for (service in AtiService.values()) {
                        val h = health[key(service, t)] ?: continue
                        h.consecutiveFailures = 0
                        h.confirmed = false
                        h.detail = "server-recovery-awaiting-probe"
                    }
                }
                for (svc in services.values) {
                    if (svc.order.none { it == TransportId.WSS || it == TransportId.HTTPS }) continue
                    svc.nextRetryAt = now
                    svc.recoveryAttempt = 0
                    svc.budgetUsed = 0
                    svc.budgetWindowStart = now
                    svc.fallbackSince = null
                    svc.lastFailoverAt = null
                }
            }
        }
        val out = ArrayList<SelectionDecision>()
        for (service in AtiService.values()) out.add(select(service, now))
        return out
    }

    @Synchronized
    fun beginRecoveryProbe(service: AtiService, nowInput: Long? = null): ProbeRequest? {
        val now = nowInput ?: nowFn()
        val svc = services[service] ?: return null
        val preferred = preferredFor(svc)
        if (preferred == null || !svc.decision.fallbackActive || svc.decision.transport == preferred) return null
        if (svc.nextRetryAt != null && now < svc.nextRetryAt!!) return null
        if (remainingBudget(svc, now) <= 0) return null
        return ProbeRequest(service, preferred, "preferred_recovery", now, 0)
    }

    @Synchronized
    fun getDecision(service: AtiService): SelectionDecision =
        services[service]?.decision ?: SelectionDecision(service = service)

    @Synchronized
    fun getHistory(service: AtiService): List<ServiceHistoryEntry> = services[service]?.history?.toList() ?: emptyList()

    @Synchronized
    fun diagnostics(nowInput: Long? = null): DiagnosticsSnapshot {
        val now = nowInput ?: nowFn()
        val healthCopy = HashMap<String, TransportHealth>()
        for ((k, h) in health) healthCopy[k] = h.copy()

        val svcCopy = LinkedHashMap<AtiService, SelectionDecision>()
        for (service in AtiService.values()) svcCopy[service] = select(service, now).copy()

        val messaging = svcCopy[AtiService.MESSAGING]!!
        val presence = svcCopy[AtiService.PRESENCE]!!
        val appActive = messaging.transport
        val presenceActive = presence.transport
        val msgHealth = appActive?.let { ensureHealth(AtiService.MESSAGING, it) }
        var appState = "unknown"
        if (msgHealth != null && msgHealth.samples > 0) {
            appState = when {
                !msgHealth.available -> "down"
                !msgHealth.confirmed -> "unknown"
                msgHealth.score < config.failBelow -> "degraded"
                else -> "healthy"
            }
        } else if (messaging.state == MachineState.PROBING) {
            appState = "unknown"
        }

        val voiceT = svcCopy[AtiService.VOICE]?.transport
        val screenT = svcCopy[AtiService.SCREEN]?.transport
        val voiceH = voiceT?.let { ensureHealth(AtiService.VOICE, it) }
        val screenH = screenT?.let { ensureHealth(AtiService.SCREEN, it) }
        var mediaState = "unknown"
        var verified = false
        if (voiceH != null && voiceH.samples > 0) {
            if (voiceH.available && voiceH.mediaVerified) {
                verified = true
                mediaState = if (voiceH.score < config.failBelow) "degraded" else "healthy"
            } else if (!voiceH.available) {
                mediaState = "down"
            } else {
                mediaState = "unknown"
            }
        } else if (svcCopy[AtiService.VOICE]?.state == MachineState.PROBING || svcCopy[AtiService.VOICE]?.state == MachineState.IDLE) {
            mediaState = "unknown"
        }
        if (screenH != null && screenH.samples > 0 && screenH.available) {
            if (screenH.mediaVerified) {
                mediaState = if (screenH.score < config.failBelow) "degraded"
                else if (mediaState == "down") "down" else "healthy"
            } else if (mediaState == "healthy") {
                mediaState = "degraded"
            }
        }

        var transportState = "unknown"
        val serverHealth = healthCopy[key(AtiService.MESSAGING, TransportId.WSS)]
            ?: healthCopy[key(AtiService.MESSAGING, TransportId.HTTPS)]
        if (serverHealth != null && serverHealth.samples > 0) {
            transportState = when {
                !serverHealth.available -> "down"
                !serverHealth.confirmed -> "unknown"
                serverHealth.score < config.failBelow -> "degraded"
                else -> "healthy"
            }
        }
        val wssCap = capabilities[TransportId.WSS]
        val transportDetail = if (wssCap?.supported == true) {
            "wss/https reachable measured by real request/heartbeat observations"
        } else wssCap?.reason ?: "server transport unavailable"

        return DiagnosticsSnapshot(
            epoch = epoch,
            lastNetworkEvent = lastNetworkEvent,
            levels = AtiLevels(
                transport = TransportLevel(transportState, transportDetail),
                app = AppLevel(appState, appActive, presenceActive),
                media = MediaLevel(mediaState, voiceT, screenT, verified),
            ),
            transports = capabilities.values.map { TransportSupport(it.id, it.supported, it.reason) },
            health = healthCopy,
            services = svcCopy,
            probePlan = planProbes(now),
        )
    }
}

// ------------------------------------------------------------------ outbox & ICE helpers

data class OutboxItem(
    val clientId: String,
    val channelId: String,
    var attempts: Int = 0,
    val createdAt: Long = 0L,
    var lastAttemptAt: Long = 0L,
)

/**
 * Bounded FIFO outbox used by transport-aware message sending. Guarantees a
 * stable client_id per logical message across transport migrations, preserves
 * per-channel order, deduplicates acknowledgements (including duplicates and
 * late acks after retry) and caps memory/retries.
 */
class MessageOutbox(
    private val maxItems: Int = 500,
    private val maxDone: Int = 1000,
) {
    private val seenClientIds = HashSet<String>()
    private val doneClientIds = LinkedHashSet<String>()
    private val doneOrder = LinkedHashSet<Long>()
    private val channel = HashMap<String, MutableList<OutboxItem>>()
    private var events = 0
    private val maxEvents = 5000

    @Synchronized
    fun enqueue(clientId: String, channelId: String, now: Long): Boolean {
        if (clientId.isEmpty()) return false
        if (doneClientIds.contains(clientId) || seenClientIds.contains(clientId)) return false
        val list = channel.getOrPut(channelId) { ArrayList() }
        if (list.size >= maxItems) return false
        seenClientIds.add(clientId)
        list.add(OutboxItem(clientId = clientId, channelId = channelId, createdAt = now))
        return true
    }

    @Synchronized
    fun pending(channelId: String, limit: Int = 50): List<OutboxItem> =
        channel[channelId]?.take(limit)?.map { it.copy() } ?: emptyList()

    @Synchronized
    fun markAttempt(clientId: String, now: Long) {
        for (list in channel.values) {
            val item = list.firstOrNull { it.clientId == clientId } ?: continue
            item.attempts += 1
            item.lastAttemptAt = now
            events += 1
            return
        }
    }

    @Synchronized
    fun ack(clientId: String?, messageId: Long?, channelId: String): String {
        if (messageId != null) {
            if (doneOrder.contains(messageId)) return "duplicate"
            doneOrder.add(messageId)
            while (doneOrder.size > maxDone) {
                val first = doneOrder.firstOrNull() ?: break
                doneOrder.remove(first)
            }
        }
        if (!clientId.isNullOrEmpty()) {
            if (doneClientIds.contains(clientId)) return "duplicate"
            doneClientIds.add(clientId)
            // Active tracking ends on ack; dedupe is retained by the bounded done set.
            seenClientIds.remove(clientId)
            while (doneClientIds.size > maxDone) {
                val first = doneClientIds.firstOrNull() ?: break
                doneClientIds.remove(first)
            }
            val list = channel[channelId]
            if (list != null) {
                list.removeAll { it.clientId == clientId }
                if (list.isEmpty()) channel.remove(channelId)
            }
        }
        events = min(maxEvents, events + 1)
        return "accepted"
    }

    @Synchronized
    fun remove(clientId: String): Boolean {
        seenClientIds.remove(clientId)
        val it = channel.entries.iterator()
        while (it.hasNext()) {
            val (channelId, list) = it.next()
            if (list.removeAll { it.clientId == clientId }) {
                if (list.isEmpty()) it.remove()
                return true
            }
            if (list.isEmpty()) it.remove()
            // Keep channel key referenced only when non-empty.
            if (channelId.isEmpty()) it.remove()
        }
        return false
    }

    @Synchronized
    fun size(): Int = channel.values.sumOf { it.size }

    @Synchronized
    fun stats(): Triple<Int, Int, Int> = Triple(size(), events, doneClientIds.size)
}

data class ParsedIceCandidate(
    val raw: String,
    val transport: String,
    val type: String,
    val protocol: String,
)

fun parseIceCandidate(candidate: String): ParsedIceCandidate {
    val raw = candidate
    val proto = Regex("\\s(udp|tcp)\\s", RegexOption.IGNORE_CASE).find(raw)?.groupValues?.get(1)?.lowercase(Locale.US)
    val typ = Regex("\\styp\\s+(host|srflx|prflx|relay)\\b", RegexOption.IGNORE_CASE).find(raw)?.groupValues?.get(1)?.lowercase(Locale.US)
    return ParsedIceCandidate(
        raw = raw,
        transport = when (proto) { "udp" -> "udp"; "tcp" -> "tcp"; else -> "unknown" },
        type = typ ?: "unknown",
        protocol = proto ?: "unknown",
    )
}

fun candidateTransport(candidate: String): TransportId? {
    val c = parseIceCandidate(candidate)
    if (c.type == "unknown" || c.transport == "unknown") return null
    if (c.type == "relay") {
        return if (c.transport == "tcp") TransportId.WEBRTC_TURN_TCP else TransportId.WEBRTC_TURN_UDP
    }
    return if (c.transport == "tcp") TransportId.WEBRTC_P2P_TCP else TransportId.WEBRTC_P2P_UDP
}

data class IceCandidateInit(val candidate: String, val sdpMid: String?, val sdpMLineIndex: Int?)

/**
 * Bounded per-peer ICE candidate buffer. Candidates arriving before the remote
 * description are queued and replayed in arrival order once it is applied.
 * Duplicate candidates are rejected to avoid redundant SDP/ICE work.
 */
class IceCandidateBuffer(private val limit: Int = 100) {
    private val pending = ArrayList<IceCandidateInit>()
    private val seen = HashSet<String>()
    private var remoteReady = false

    val hasRemoteDescription: Boolean get() = remoteReady
    val size: Int get() = synchronized(this) { pending.size }

    @Synchronized
    fun add(candidate: IceCandidateInit): String {
        val raw = candidate.candidate
        val key = "${candidate.sdpMid ?: ""}|${candidate.sdpMLineIndex ?: ""}|$raw"
        if (seen.contains(key)) return "duplicate"
        if (pending.size >= max(1, limit)) return "overflow"
        seen.add(key)
        if (!remoteReady) pending.add(candidate)
        return "queued"
    }

    @Synchronized
    fun markRemoteDescriptionReady(): List<IceCandidateInit> {
        remoteReady = true
        val out = pending.toList()
        pending.clear()
        return out
    }

    @Synchronized
    fun reset() {
        pending.clear()
        seen.clear()
        remoteReady = false
    }
}

data class IceGatheringResult(
    val status: String,
    val failure: FailureKind? = null,
    val hasUdp: Boolean,
    val hasTcp: Boolean,
    val hasRelay: Boolean,
)

/**
 * Detect ICE gathering timeouts/failures and whether gathered candidates imply
 * UDP blocking. Never reports healthy: the caller must still verify RTP.
 */
fun evaluateIceGathering(
    elapsedMs: Long,
    timeoutMs: Long,
    candidates: List<String>,
    failed: Boolean = false,
    errorCode: Int? = null,
): IceGatheringResult {
    val parsed = candidates.map { parseIceCandidate(it) }
    val hasUdp = parsed.any { it.transport == "udp" }
    val hasTcp = parsed.any { it.transport == "tcp" }
    val hasRelay = parsed.any { it.type == "relay" }
    if (failed) {
        val failure = if (errorCode == 701) FailureKind.RELAY_UNAVAILABLE else FailureKind.ICE
        return IceGatheringResult("failed", failure, hasUdp, hasTcp, hasRelay)
    }
    if (elapsedMs >= timeoutMs && parsed.isEmpty()) {
        return IceGatheringResult("timeout", FailureKind.TIMEOUT, hasUdp, hasTcp, hasRelay)
    }
    if (elapsedMs >= timeoutMs && parsed.isNotEmpty() && !hasTcp && !hasRelay) {
        return IceGatheringResult("complete", null, hasUdp, hasTcp, hasRelay)
    }
    if (parsed.isNotEmpty() && !hasUdp && hasTcp) {
        return IceGatheringResult("udp_blocked", FailureKind.UDP_BLOCKED, hasUdp, hasTcp, hasRelay)
    }
    if (elapsedMs >= timeoutMs) return IceGatheringResult("complete", null, hasUdp, hasTcp, hasRelay)
    return IceGatheringResult("pending", null, hasUdp, hasTcp, hasRelay)
}

// ------------------------------------------------------------------ media diagnostics & policy

const val MAX_CHANNEL_HTTP_AUTO_RETRIES = 3

/**
 * Bounded jittered retry delay for per-channel HTTPS fallback sends. Returns
 * null once the attempt budget is exhausted so callers surface the real error
 * instead of retrying forever.
 */
fun channelHttpRetryDelayMs(attempt: Int, random: Double): Long? {
    if (attempt !in 1..MAX_CHANNEL_HTTP_AUTO_RETRIES) return null
    val base = minOf(8000L, 500L * (1L shl (attempt - 1)))
    val r = if (random.isFinite()) random.coerceIn(0.0, 1.0) else 0.5
    return Math.round(base * (0.75 + r * 0.5))
}

/**
 * Pure media-stall policy shared with the desktop client. Only a connected peer
 * with verified RTP progress is eligible, and restarts are strictly bounded.
 */
fun shouldRestartForMediaStall(
    now: Long,
    lastRtpAt: Long?,
    mediaVerified: Boolean,
    linked: Boolean,
    mediaStallRestarts: Int,
    iceRestarts: Int,
    stallMs: Long = 8000L,
    maxStallRestarts: Int = 1,
    maxIceRestarts: Int = 2,
): Boolean {
    if (!linked || !mediaVerified || lastRtpAt == null) return false
    if (now - lastRtpAt < stallMs) return false
    return mediaStallRestarts < maxStallRestarts && iceRestarts < maxIceRestarts
}

data class StatsEntry(
    val id: String,
    val type: String,
    val members: Map<String, Any?>,
)

data class RtpCounters(
    val bytesSent: Long = 0L,
    val bytesReceived: Long = 0L,
    val packetsSent: Long = 0L,
    val packetsReceived: Long = 0L,
    val packetsLost: Long = 0L,
    val jitterMs: Double = 0.0,
    val packetLoss: Double? = null,
    val throughputKbps: Double? = null,
)

data class PeerMediaEncryption(
    val status: String,
    val dtlsState: String? = null,
    val srtpCipher: String? = null,
    val dtlsCipher: String? = null,
    val tlsVersion: String? = null,
)

data class ParsedPeerMediaReport(
    val selectedPair: String? = null,
    val selectedPairState: String? = null,
    val candidatePairFailed: Boolean = false,
    val localCandidateType: String? = null,
    val remoteCandidateType: String? = null,
    val candidateProtocol: String? = null,
    val mediaTransport: TransportId? = null,
    val rttMs: Double? = null,
    val audio: RtpCounters = RtpCounters(),
    val video: RtpCounters = RtpCounters(),
    val encryption: PeerMediaEncryption = PeerMediaEncryption("unverified"),
)

data class PeerMediaDiagnostics(
    val peerId: String,
    val iceConnectionState: String,
    val connectionState: String,
    val selectedPair: String?,
    val transport: TransportId?,
    val localCandidateType: String?,
    val remoteCandidateType: String?,
    val candidateProtocol: String?,
    val iceGathering: String,
    val iceGatheringMs: Long?,
    val iceGatherError: String?,
    val restartCount: Int,
    val mediaVerified: Boolean,
    val audio: RtpCounters,
    val video: RtpCounters,
    val lastRtpAt: Long?,
    val lastError: String?,
    val updatedAt: Long,
)

private fun statsString(members: Map<String, Any?>?, key: String): String? =
    (members?.get(key) as? String)?.takeIf { it.isNotEmpty() }

private fun statsNumber(members: Map<String, Any?>?, key: String): Double? =
    (members?.get(key) as? Number)?.toDouble()?.takeIf { it.isFinite() }

private fun statsBoolean(members: Map<String, Any?>?, key: String): Boolean =
    members?.get(key) as? Boolean == true

/** Normalize RFC 9147 / W3C stats DTLS wire-version names. */
fun normalizeDtlsVersion(raw: String?): String? {
    if (raw.isNullOrEmpty()) return null
    return when (raw.lowercase(Locale.US)) {
        "fefd", "fefd02" -> "DTLS 1.2"
        "fefc", "fefd03" -> "DTLS 1.3"
        else -> raw
    }
}

/** Map a selected ICE candidate pair to an ATI media transport path. */
fun mediaTransportFor(protocol: String?, localType: String?, remoteType: String?): TransportId? {
    val p = protocol?.lowercase(Locale.US)?.trim().orEmpty()
    if (p.isEmpty()) return null
    val tcp = p == "tcp"
    val relay = localType == "relay" || remoteType == "relay"
    return when {
        relay && tcp -> TransportId.WEBRTC_TURN_TCP
        relay -> TransportId.WEBRTC_TURN_UDP
        tcp -> TransportId.WEBRTC_P2P_TCP
        else -> TransportId.WEBRTC_P2P_UDP
    }
}

/**
 * Parse DTLS-SRTP state from getStats() entries. Verified only when the engine
 * reports a connected DTLS transport plus a non-empty SRTP cipher; nothing is
 * ever inferred from signaling or the mere existence of a PeerConnection.
 */
fun parsePeerMediaEncryption(entries: List<StatsEntry>?): PeerMediaEncryption {
    if (entries == null) return PeerMediaEncryption("unsupported")
    val transports = entries.filter { it.type == "transport" }
    val pairs = entries.filter { it.type == "candidate-pair" }
    val selectedPair = pairs.firstOrNull { statsBoolean(it.members, "selected") }
        ?: pairs.firstOrNull {
            statsBoolean(it.members, "nominated") &&
                (statsString(it.members, "state") == "succeeded" || statsString(it.members, "state") == null)
        }
    val pairActive = selectedPair != null && (
        statsString(selectedPair.members, "state") == "succeeded" ||
            statsBoolean(selectedPair.members, "selected") ||
            statsBoolean(selectedPair.members, "nominated")
        )
    val pairTransportId = selectedPair?.let { statsString(it.members, "transportId") }
    var transport = if (pairTransportId != null) transports.firstOrNull { it.id == pairTransportId } else null
    if (transport == null) {
        transport = transports.firstOrNull {
            statsString(it.members, "dtlsState") != null || statsString(it.members, "srtpCipher") != null
        } ?: transports.firstOrNull()
    }
    if (transport == null) {
        // Some engines inline transport fields on the stats entry itself.
        transport = entries.firstOrNull {
            statsString(it.members, "dtlsState") != null || statsString(it.members, "srtpCipher") != null
        }
    }
    if (transport == null) return PeerMediaEncryption("unverified")

    val dtlsState = statsString(transport.members, "dtlsState")
    val srtpCipher = statsString(transport.members, "srtpCipher")
    val dtlsCipher = statsString(transport.members, "dtlsCipher")
    val tlsVersion = normalizeDtlsVersion(statsString(transport.members, "tlsVersion"))
    val base = PeerMediaEncryption(
        status = "unverified",
        dtlsState = dtlsState,
        srtpCipher = srtpCipher,
        dtlsCipher = dtlsCipher,
        tlsVersion = tlsVersion,
    )
    if (dtlsState == "connected" && !srtpCipher.isNullOrEmpty()) return base.copy(status = "verified")
    if (dtlsState == "new" || dtlsState == "connecting") return base.copy(status = "pending")
    if (dtlsState == null && !srtpCipher.isNullOrEmpty() && pairActive) return base.copy(status = "verified")
    return base
}

/**
 * Pure parser for WebRTC getStats() entries: selected ICE candidate pair,
 * RTP byte/packet counters and DTLS-SRTP state. Mirrors desktop
 * parsePeerMediaReport so both clients derive health from the same evidence.
 */
fun parsePeerMediaReport(entries: List<StatsEntry>?): ParsedPeerMediaReport {
    if (entries == null) {
        return ParsedPeerMediaReport(encryption = PeerMediaEncryption("unsupported"))
    }
    val byId = entries.associateBy { it.id }
    val pairs = entries.filter { it.type == "candidate-pair" }
    val transports = entries.filter { it.type == "transport" }
    val transportSelectedId = transports
        .asSequence()
        .mapNotNull { statsString(it.members, "selectedCandidatePairId") }
        .firstOrNull()
    val pair = pairs.firstOrNull { statsBoolean(it.members, "selected") }
        ?: transportSelectedId?.let { id -> pairs.firstOrNull { it.id == id } }
        ?: pairs.firstOrNull {
            statsBoolean(it.members, "nominated") &&
                (statsString(it.members, "state") == "succeeded" || statsString(it.members, "state") == null)
        }
        ?: pairs.firstOrNull { statsString(it.members, "state") == "succeeded" }

    val pairState = pair?.let { statsString(it.members, "state") }
    // Only the selected/nominated pair decides failure; failed backup pairs
    // while another pair succeeded must never report a media failure.
    val pairFailed = pairState == "failed"

    val local = pair?.let { statsString(it.members, "localCandidateId") }?.let { byId[it]?.members }
    val remote = pair?.let { statsString(it.members, "remoteCandidateId") }?.let { byId[it]?.members }
    val localType = statsString(local, "candidateType")
    val remoteType = statsString(remote, "candidateType")
    val protocol = (
        statsString(pair?.members, "protocol")
            ?: statsString(local, "protocol")
            ?: statsString(remote, "protocol")
        )?.lowercase(Locale.US)?.takeIf { it.isNotEmpty() }
    val selectedPair = if (pair != null && (localType != null || remoteType != null || protocol != null)) {
        "${localType ?: "?"}->${remoteType ?: "?"} (${protocol ?: "?"})"
    } else null
    val rtt = statsNumber(pair?.members, "currentRoundTripTime")
        ?.takeIf { it >= 0 }
        ?.let { Math.round(it * 1000.0).toDouble() }

    var audioBytesSent = 0L; var audioBytesReceived = 0L
    var audioPacketsSent = 0L; var audioPacketsReceived = 0L
    var audioLost = 0L; var audioJitter = 0.0
    var videoBytesSent = 0L; var videoBytesReceived = 0L
    var videoPacketsSent = 0L; var videoPacketsReceived = 0L
    var videoLost = 0L; var videoJitter = 0.0
    for (entry in entries) {
        if (entry.type != "inbound-rtp" && entry.type != "outbound-rtp") continue
        val m = entry.members
        val kind = statsString(m, "kind") ?: statsString(m, "mediaType")
        val isAudio = kind == "audio"
        val isVideo = kind == "video"
        if (!isAudio && !isVideo) continue
        if (entry.type == "outbound-rtp") {
            val bytes = (statsNumber(m, "bytesSent") ?: 0.0).toLong()
            val packets = (statsNumber(m, "packetsSent") ?: 0.0).toLong()
            if (isAudio) { audioBytesSent += bytes; audioPacketsSent += packets }
            else { videoBytesSent += bytes; videoPacketsSent += packets }
        } else {
            val bytes = (statsNumber(m, "bytesReceived") ?: 0.0).toLong()
            val packets = (statsNumber(m, "packetsReceived") ?: 0.0).toLong()
            val lost = maxOf(0L, (statsNumber(m, "packetsLost") ?: 0.0).toLong())
            val jitter = (statsNumber(m, "jitter") ?: 0.0) * 1000.0
            if (isAudio) {
                audioBytesReceived += bytes; audioPacketsReceived += packets
                audioLost += lost; audioJitter += jitter
            } else {
                videoBytesReceived += bytes; videoPacketsReceived += packets
                videoLost += lost; videoJitter += jitter
            }
        }
    }

    return ParsedPeerMediaReport(
        selectedPair = selectedPair,
        selectedPairState = pairState,
        candidatePairFailed = pairFailed,
        localCandidateType = localType,
        remoteCandidateType = remoteType,
        candidateProtocol = protocol,
        mediaTransport = mediaTransportFor(protocol, localType, remoteType),
        rttMs = rtt,
        audio = RtpCounters(
            bytesSent = audioBytesSent,
            bytesReceived = audioBytesReceived,
            packetsSent = audioPacketsSent,
            packetsReceived = audioPacketsReceived,
            packetsLost = audioLost,
            jitterMs = audioJitter,
        ),
        video = RtpCounters(
            bytesSent = videoBytesSent,
            bytesReceived = videoBytesReceived,
            packetsSent = videoPacketsSent,
            packetsReceived = videoPacketsReceived,
            packetsLost = videoLost,
            jitterMs = videoJitter,
        ),
        encryption = parsePeerMediaEncryption(entries),
    )
}

/**
 * Media is verified only when real RTP bytes AND packets were counted on the
 * session. Signaling/ICE completion alone never marks a media path healthy.
 */
fun isMediaVerified(report: ParsedPeerMediaReport): Boolean {
    val bytes = report.audio.bytesSent + report.audio.bytesReceived +
        report.video.bytesSent + report.video.bytesReceived
    val packets = report.audio.packetsSent + report.audio.packetsReceived +
        report.video.packetsSent + report.video.packetsReceived
    return bytes > 0 && packets > 0
}
