package com.siow.mobile.data

import java.util.Locale
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Android transport-intelligence runtime wiring.
 *
 * Mirrors `src/lib/transport.ts` on the desktop client: one
 * [AdaptiveTransportManager] per active session plus small recording helpers
 * used by the API client, WebSocket client, Store and VoiceEngine. Health is
 * only ever derived from real observations (HTTP requests, authenticated WS
 * heartbeats and verified RTP/ICE stats).
 */
object TransportRuntime {
    data class EndpointTransportConfig(
        val baseUrl: String,
        val turnUrls: List<String> = emptyList(),
        val relayAuthorized: Boolean? = null,
        val webrtc: Boolean = true,
        val http2Negotiated: Boolean? = null,
    )

    private val lock = Any()
    private val diagListeners = CopyOnWriteArrayList<(DiagnosticsSnapshot) -> Unit>()
    private val selectionListeners = CopyOnWriteArrayList<(SelectionDecision) -> Unit>()

    @Volatile
    private var capabilityInput: CapabilityInput = CapabilityInput(
        secureEndpoint = true,
        webrtc = true,
        turnUrls = emptyList(),
        relayAuthorized = false,
    )

    @Volatile
    private var manager: AdaptiveTransportManager = createManager(capabilityInput)
    private var unbindSelection: (() -> Unit)? = null

    private fun bindSelection(m: AdaptiveTransportManager) {
        unbindSelection?.invoke()
        unbindSelection = m.onSelectionChange { decision ->
            for (listener in selectionListeners) {
                try {
                    listener(decision)
                } catch (_: Throwable) {
                    // selection listeners must never break transport handling
                }
            }
            notifyListeners()
        }
    }

    init {
        bindSelection(manager)
    }

    private fun createManager(input: CapabilityInput): AdaptiveTransportManager {
        return AdaptiveTransportManager(capabilityInput = input)
    }

    private fun notifyListeners() {
        if (diagListeners.isEmpty()) return
        val snap = try {
            manager.diagnostics()
        } catch (_: Throwable) {
            return
        }
        for (listener in diagListeners) {
            try {
                listener(snap)
            } catch (_: Throwable) {
                // diagnostics listeners must never break transport handling
            }
        }
    }

    fun subscribeDiagnostics(listener: (DiagnosticsSnapshot) -> Unit): () -> Unit {
        diagListeners.add(listener)
        return { diagListeners.remove(listener) }
    }

    fun subscribeSelection(listener: (SelectionDecision) -> Unit): () -> Unit {
        selectionListeners.add(listener)
        return { selectionListeners.remove(listener) }
    }

    fun endpointCapabilitiesInput(cfg: EndpointTransportConfig): CapabilityInput {
        val base = cfg.baseUrl.trim()
        val secure = try {
            val u = java.net.URI(base)
            val scheme = u.scheme?.lowercase(Locale.US)
            scheme == "https" || (scheme == "http" && Endpoints.isLoopbackHost(u.host ?: ""))
        } catch (_: Throwable) {
            false
        }
        val turnUrls = cfg.turnUrls
            .map { it.trim() }
            .filter { Regex("^turns?:", RegexOption.IGNORE_CASE).containsMatchIn(it) }
        return CapabilityInput(
            secureEndpoint = secure,
            webrtc = cfg.webrtc,
            turnUrls = turnUrls,
            relayAuthorized = cfg.relayAuthorized ?: turnUrls.isNotEmpty(),
            http2Negotiated = cfg.http2Negotiated,
        )
    }

    fun configureForEndpoint(cfg: EndpointTransportConfig) {
        synchronized(lock) {
            capabilityInput = endpointCapabilitiesInput(cfg)
            manager.updateCapabilities(capabilityInput)
        }
        notifyListeners()
    }

    fun recordTransportObservation(obs: AtiObservation) {
        manager.record(obs)
        notifyListeners()
    }

    /** Map an unknown thrown error into an observation on the HTTPS control path. */
    fun recordApiObservation(
        method: String,
        path: String,
        ok: Boolean,
        latencyMs: Long,
        status: Int? = null,
        error: Throwable? = null,
        timeout: Boolean = false,
        upload: Boolean = false,
        throughputKbps: Double? = null,
        services: List<AtiService>? = null,
    ) {
        var failure = when {
            ok -> FailureKind.NONE
            timeout -> FailureKind.TIMEOUT
            status != null && status >= 400 -> when (status) {
                401, 403 -> FailureKind.AUTH
                429 -> FailureKind.RATE_LIMIT
                else -> FailureKind.HTTP
            }
            else -> classifyFailure(error)
        }
        if (!ok && (failure == FailureKind.UNKNOWN || failure == FailureKind.OFFLINE)) {
            failure = FailureKind.TCP
        }
        val detail = if (ok) null else buildString {
            append(method).append(' ').append(path)
            if (status != null) append(" -> ").append(status)
        }
        val targetServices = services ?: listOf(AtiService.MESSAGING, AtiService.PRESENCE, AtiService.FILES)
        for (service in targetServices) {
            manager.record(
                AtiObservation(
                    transport = TransportId.HTTPS,
                    service = service,
                    success = ok,
                    failure = failure,
                    latencyMs = latencyMs.toDouble(),
                    timeout = timeout,
                    throughputKbps = if (service == AtiService.FILES || upload) throughputKbps else null,
                    detail = detail,
                )
            )
        }
        notifyListeners()
    }

    /** Record an authenticated WS heartbeat/connect observation (WSS transport). */
    fun recordWsObservation(
        ok: Boolean,
        rttMs: Long? = null,
        failure: FailureKind = FailureKind.NONE,
        timeout: Boolean = false,
        detail: String? = null,
    ) {
        val latency = rttMs?.toDouble()?.takeIf { it.isFinite() }
        for (service in listOf(AtiService.MESSAGING, AtiService.PRESENCE)) {
            manager.record(
                AtiObservation(
                    transport = TransportId.WSS,
                    service = service,
                    success = ok,
                    failure = if (ok) FailureKind.NONE else if (failure == FailureKind.NONE) FailureKind.WS else failure,
                    latencyMs = latency,
                    timeout = timeout,
                    detail = detail,
                )
            )
        }
        notifyListeners()
    }

    /** Record verified media observations from the WebRTC voice engine. */
    fun recordMediaObservation(
        service: AtiService,
        transport: TransportId,
        ok: Boolean,
        failure: FailureKind = FailureKind.NONE,
        latencyMs: Double? = null,
        jitterMs: Double? = null,
        packetLoss: Double? = null,
        throughputKbps: Double? = null,
        bytes: Long? = null,
        packets: Long? = null,
        timeout: Boolean = false,
        instability: Int = 0,
        detail: String? = null,
    ) {
        manager.record(
            AtiObservation(
                transport = transport,
                service = service,
                success = ok,
                failure = if (ok) FailureKind.NONE else if (failure == FailureKind.NONE) FailureKind.ICE else failure,
                latencyMs = latencyMs,
                jitterMs = jitterMs,
                packetLoss = packetLoss,
                throughputKbps = throughputKbps,
                bytes = bytes,
                packets = packets,
                timeout = timeout,
                instability = instability,
                detail = detail,
            )
        )
        notifyListeners()
    }

    fun noteNetworkEvent(event: NetworkEvent, now: Long? = null): List<SelectionDecision> {
        val out = manager.noteNetworkEvent(event, now)
        notifyListeners()
        return out
    }

    fun tick(now: Long? = null): List<ProbeRequest> {
        val (_, probes) = manager.tick(now)
        notifyListeners()
        return probes
    }

    fun markProbe(req: ProbeRequest, now: Long? = null) {
        manager.markProbe(req, now)
        notifyListeners()
    }

    fun snapshot(): DiagnosticsSnapshot = manager.diagnostics()

    fun decision(service: AtiService): SelectionDecision = manager.getDecision(service)

    fun history(service: AtiService): List<ServiceHistoryEntry> = manager.getHistory(service)

    /** Fresh session: drop all previous observations, retry budgets and cooldowns. */
    fun reset() {
        synchronized(lock) {
            val next = createManager(capabilityInput)
            manager = next
            bindSelection(next)
        }
        notifyListeners()
    }

    /** Re-evaluate capabilities only (keeps current health history intact). */
    fun refreshCapabilities() {
        manager.updateCapabilities(capabilityInput)
        notifyListeners()
    }

    /** Test-only helper to set capabilities before creating the manager. */
    fun setCapabilityInputForTests(input: CapabilityInput) {
        synchronized(lock) {
            capabilityInput = input
            manager.updateCapabilities(input)
        }
        notifyListeners()
    }
}
