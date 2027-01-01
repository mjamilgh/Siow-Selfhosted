package com.siow.mobile.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure JVM tests for the Android ATI mirror and its media/diagnostics parsers.
 * They run without an emulator or Android framework dependencies.
 */
class AtiUnitTest {
    private class Clock(var now: Long = 10_000L) {
        fun advance(ms: Long): Long {
            now += ms
            return now
        }

        fun manager(
            config: AtiConfig? = null,
            capabilities: Map<TransportId, TransportCapability>? = null,
            input: CapabilityInput = CapabilityInput(secureEndpoint = true, webrtc = true),
            random: Double = 0.5,
        ): AdaptiveTransportManager = AdaptiveTransportManager(
            userConfig = config,
            capabilities = capabilities,
            capabilityInput = input,
            nowFn = { now },
            randomFn = { random },
        )
    }

    private fun good(
        transport: TransportId,
        service: AtiService,
        latency: Double = 40.0,
        jitter: Double = 4.0,
        loss: Double = 0.002,
        throughput: Double = 400.0,
        bytes: Long? = null,
        packets: Long? = null,
        detail: String? = null,
    ) = AtiObservation(
        transport = transport,
        service = service,
        success = true,
        latencyMs = latency,
        jitterMs = jitter,
        packetLoss = loss,
        throughputKbps = throughput,
        bytes = bytes,
        packets = packets,
        detail = detail,
    )

    private fun ManifestEntry(
        id: String,
        type: String,
        members: Map<String, Any?>,
    ) = StatsEntry(id, type, members)

    @Test
    fun capabilitiesReportUnsupportedSelfHostedPathsAndOptionalTurn() {
        val caps = buildTransportCapabilities(CapabilityInput(secureEndpoint = true, webrtc = true, turnUrls = emptyList()))
        assertFalse(caps.getValue(TransportId.HTTP3).supported)
        assertEquals("not-supported-self-hosted", caps.getValue(TransportId.HTTP3).reason)
        assertFalse(caps.getValue(TransportId.HTTP2).supported)
        assertEquals(false, caps.getValue(TransportId.HTTP2).independentlySelectable)
        assertTrue(caps.getValue(TransportId.WEBRTC_P2P_UDP).supported)
        assertTrue(caps.getValue(TransportId.WEBRTC_P2P_TCP).supported)
        assertFalse(caps.getValue(TransportId.WEBRTC_TURN_UDP).supported)
        assertEquals("no-turn-relay-configured", caps.getValue(TransportId.WEBRTC_TURN_UDP).reason)
        assertFalse(caps.getValue(TransportId.WEBRTC_TURN_TCP).supported)

        val urls = listOf("turn:relay.example:3478?transport=udp", "turns:relay.example:5349?transport=tcp")
        val authorized = buildTransportCapabilities(
            CapabilityInput(secureEndpoint = true, webrtc = true, turnUrls = urls, relayAuthorized = true),
        )
        assertTrue(authorized.getValue(TransportId.WEBRTC_TURN_UDP).supported)
        assertTrue(authorized.getValue(TransportId.WEBRTC_TURN_TCP).supported)
        val unauthorized = buildTransportCapabilities(
            CapabilityInput(secureEndpoint = true, webrtc = true, turnUrls = urls, relayAuthorized = false),
        )
        assertFalse(unauthorized.getValue(TransportId.WEBRTC_TURN_UDP).supported)
        assertEquals("turn-relay-not-authorized", unauthorized.getValue(TransportId.WEBRTC_TURN_UDP).reason)
        assertFalse(unauthorized.getValue(TransportId.WEBRTC_TURN_TCP).supported)
    }

    @Test
    fun unsupportedTransportsNeverSelectEvenWithObservations() {
        val m = Clock().manager()
        m.record(good(TransportId.HTTPS, AtiService.FILES))
        m.record(good(TransportId.HTTP3, AtiService.FILES))
        m.record(good(TransportId.WEBRTC_TURN_UDP, AtiService.VOICE, bytes = 9000, packets = 50))
        assertEquals(TransportId.HTTPS, m.getDecision(AtiService.FILES).transport)
        assertEquals(TransportId.WEBRTC_P2P_UDP, m.getDecision(AtiService.VOICE).transport)
        assertFalse(m.getDecision(AtiService.VOICE).transport == TransportId.WEBRTC_TURN_UDP)
    }

    @Test
    fun wssFailoverAndHysteresisRecoveryAreBounded() {
        val clock = Clock()
        val m = clock.manager()
        m.record(good(TransportId.WSS, AtiService.MESSAGING))
        m.record(good(TransportId.WSS, AtiService.PRESENCE))
        assertEquals(MachineState.ACTIVE, m.getDecision(AtiService.MESSAGING).state)
        assertTrue(m.getDecision(AtiService.MESSAGING).transport == TransportId.WSS)

        m.record(
            AtiObservation(
                transport = TransportId.WSS,
                service = AtiService.MESSAGING,
                success = false,
                failure = FailureKind.TLS,
            ),
        )
        var d = m.getDecision(AtiService.MESSAGING)
        assertEquals(MachineState.FAILING, d.state)
        assertEquals(TransportId.WSS, d.transport)

        m.record(good(TransportId.HTTPS, AtiService.MESSAGING, latency = 60.0))
        d = m.getDecision(AtiService.MESSAGING)
        assertEquals(TransportId.HTTPS, d.transport)
        assertEquals(MachineState.FAILOVER, d.state)
        assertTrue(d.fallbackActive)
        assertEquals(FailureKind.TLS, d.fallbackReason?.let { FailureKind.fromWire(it) })
        assertTrue(m.getHistory(AtiService.MESSAGING).any { it.from == TransportId.WSS && it.to == TransportId.HTTPS })

        // A single preferred success does not flap back during cooldown.
        clock.advance(500)
        m.record(good(TransportId.WSS, AtiService.MESSAGING))
        assertEquals(TransportId.HTTPS, m.getDecision(AtiService.MESSAGING).transport)
        clock.advance(6000)
        m.record(good(TransportId.WSS, AtiService.MESSAGING))
        d = m.getDecision(AtiService.MESSAGING)
        assertEquals(TransportId.WSS, d.transport)
        assertEquals(MachineState.ACTIVE, d.state)
    }

    @Test
    fun softDegradationNeedsSustainButEmergencyFailsOverImmediately() {
        val clock = Clock()
        val m = clock.manager()
        m.record(good(TransportId.WSS, AtiService.MESSAGING))
        m.record(good(TransportId.HTTPS, AtiService.MESSAGING))
        // Moderate degradation: score lands below failBelow (55) but above the
        // emergency threshold (30), so the sustain window must gate failover.
        m.record(
            AtiObservation(
                transport = TransportId.WSS,
                service = AtiService.MESSAGING,
                success = true,
                latencyMs = 600.0,
                jitterMs = 60.0,
                packetLoss = 0.06,
                throughputKbps = 300.0,
            ),
        )
        val degradedScore = m.getHealth(AtiService.MESSAGING, TransportId.WSS).score
        assertTrue(degradedScore < 55.0 && degradedScore >= 30.0)
        // Not yet sustained; still WSS.
        assertEquals(TransportId.WSS, m.getDecision(AtiService.MESSAGING).transport)
        clock.advance(1000)
        m.tick()
        assertEquals(TransportId.WSS, m.getDecision(AtiService.MESSAGING).transport)
        clock.advance(2000)
        m.tick()
        assertEquals(TransportId.HTTPS, m.getDecision(AtiService.MESSAGING).transport)
        assertEquals(MachineState.FAILOVER, m.getDecision(AtiService.MESSAGING).state)

        val clock2 = Clock()
        val m2 = clock2.manager()
        m2.record(good(TransportId.WSS, AtiService.MESSAGING))
        m2.record(good(TransportId.HTTPS, AtiService.MESSAGING))
        m2.record(
            AtiObservation(
                transport = TransportId.WSS,
                service = AtiService.MESSAGING,
                success = true,
                latencyMs = 3000.0,
                jitterMs = 400.0,
                packetLoss = 0.6,
                timeout = true,
                throughputKbps = 0.1,
            ),
        )
        assertEquals(TransportId.HTTPS, m2.getDecision(AtiService.MESSAGING).transport)
    }

    @Test
    fun retryBudgetAndNetworkEventsAreDeterministic() {
        val clock = Clock()
        val m = clock.manager()
        m.record(good(TransportId.WSS, AtiService.MESSAGING))
        m.record(good(TransportId.HTTPS, AtiService.MESSAGING))
        m.record(
            AtiObservation(
                transport = TransportId.WSS,
                service = AtiService.MESSAGING,
                success = false,
                failure = FailureKind.SERVER_STOPPING,
            ),
        )
        val firstRecoveryAt = m.getDecision(AtiService.MESSAGING).recovery.nextRetryAt
        assertNotNull(firstRecoveryAt)
        clock.now = firstRecoveryAt!!
        val probes = m.planProbes()
        assertTrue(probes.any { it.service == AtiService.MESSAGING && it.kind == "preferred_recovery" })
        repeat(5) {
            val req = m.planProbes().firstOrNull {
                it.service == AtiService.MESSAGING && it.kind == "preferred_recovery"
            }
            if (req != null) {
                m.markProbe(req)
                clock.advance(31_000)
            }
        }
        assertEquals(TransportId.HTTPS, m.getDecision(AtiService.MESSAGING).transport)
        val snap = m.diagnostics()
        assertEquals(AtiService.MESSAGING, snap.services.getValue(AtiService.MESSAGING).service)

        m.noteNetworkEvent(NetworkEvent.OFFLINE)
        assertFalse(m.getHealth(AtiService.MESSAGING, TransportId.WSS).available)
        assertFalse(m.getHealth(AtiService.MESSAGING, TransportId.HTTPS).available)
        assertNull(m.getDecision(AtiService.MESSAGING).transport)
        assertEquals(MachineState.EXHAUSTED, m.getDecision(AtiService.MESSAGING).state)
        m.noteNetworkEvent(NetworkEvent.ONLINE)
        m.record(good(TransportId.WSS, AtiService.MESSAGING))
        assertEquals(NetworkEvent.ONLINE, m.diagnostics().lastNetworkEvent)
        assertEquals(TransportId.WSS, m.getDecision(AtiService.MESSAGING).transport)
    }

    @Test
    fun mediaRequiresBothRealRtpBytesAndPackets() {
        val clock = Clock()
        val m = clock.manager()
        m.record(AtiObservation(TransportId.WEBRTC_P2P_UDP, AtiService.VOICE, success = true, bytes = 0, packets = 0))
        assertFalse(m.getHealth(AtiService.VOICE, TransportId.WEBRTC_P2P_UDP).mediaVerified)
        assertTrue(m.diagnostics().levels.media.state != "healthy")

        val clock2 = Clock()
        val m2 = clock2.manager()
        m2.record(AtiObservation(TransportId.WEBRTC_P2P_UDP, AtiService.VOICE, success = true, bytes = 12000, packets = 0))
        assertFalse(m2.getHealth(AtiService.VOICE, TransportId.WEBRTC_P2P_UDP).mediaVerified)
        val m3 = Clock().manager()
        m3.record(AtiObservation(TransportId.WEBRTC_P2P_UDP, AtiService.VOICE, success = true, bytes = 0, packets = 90))
        assertFalse(m3.getHealth(AtiService.VOICE, TransportId.WEBRTC_P2P_UDP).mediaVerified)

        val m4 = Clock().manager()
        m4.record(good(TransportId.WEBRTC_P2P_UDP, AtiService.VOICE, bytes = 12000, packets = 90))
        assertTrue(m4.getHealth(AtiService.VOICE, TransportId.WEBRTC_P2P_UDP).mediaVerified)
        assertEquals("healthy", m4.diagnostics().levels.media.state)
        assertTrue(m4.diagnostics().levels.media.verifiedByRtp)
    }

    @Test
    fun udpBlockedMediaSelectsDirectTcpAndAuthorizedTurnOnlyAfterP2pFails() {
        val m = Clock().manager()
        m.record(AtiObservation(TransportId.WEBRTC_P2P_UDP, AtiService.VOICE, success = false, failure = FailureKind.UDP_BLOCKED))
        m.record(good(TransportId.WEBRTC_P2P_TCP, AtiService.VOICE, bytes = 6400, packets = 42, detail = "tcp pair"))
        var d = m.getDecision(AtiService.VOICE)
        assertEquals(TransportId.WEBRTC_P2P_TCP, d.transport)
        assertEquals(MachineState.FAILOVER, d.state)
        assertEquals(FailureKind.UDP_BLOCKED, FailureKind.fromWire(d.fallbackReason))

        val urls = listOf("turn:relay.example:3478?transport=udp", "turns:relay.example:5349?transport=tcp")
        val relay = Clock().manager(
            input = CapabilityInput(secureEndpoint = true, webrtc = true, turnUrls = urls, relayAuthorized = true),
        )
        relay.record(AtiObservation(TransportId.WEBRTC_P2P_UDP, AtiService.VOICE, success = false, failure = FailureKind.UDP_BLOCKED))
        relay.record(AtiObservation(TransportId.WEBRTC_P2P_TCP, AtiService.VOICE, success = false, failure = FailureKind.TCP))
        relay.record(AtiObservation(TransportId.WEBRTC_TURN_UDP, AtiService.VOICE, success = false, failure = FailureKind.RELAY_UNAVAILABLE))
        relay.record(good(TransportId.WEBRTC_TURN_TCP, AtiService.VOICE, latency = 120.0, bytes = 8000, packets = 70))
        d = relay.getDecision(AtiService.VOICE)
        assertEquals(TransportId.WEBRTC_TURN_TCP, d.transport)
        assertTrue(d.fallbackActive)
    }

    @Test
    fun servicesSelectIndependentlyAndProbePlanIsBounded() {
        val m = Clock().manager()
        m.record(good(TransportId.WSS, AtiService.MESSAGING))
        m.record(good(TransportId.WSS, AtiService.PRESENCE))
        m.record(good(TransportId.HTTPS, AtiService.FILES))
        m.record(good(TransportId.WEBRTC_P2P_UDP, AtiService.VOICE, bytes = 12000, packets = 90))
        m.record(AtiObservation(TransportId.WSS, AtiService.MESSAGING, success = false, failure = FailureKind.TLS))
        m.record(good(TransportId.HTTPS, AtiService.MESSAGING, latency = 60.0))
        assertEquals(TransportId.HTTPS, m.getDecision(AtiService.MESSAGING).transport)
        assertEquals(TransportId.WSS, m.getDecision(AtiService.PRESENCE).transport)
        assertEquals(TransportId.HTTPS, m.getDecision(AtiService.FILES).transport)
        assertEquals(TransportId.WEBRTC_P2P_UDP, m.getDecision(AtiService.VOICE).transport)
        assertTrue(m.planProbes().size <= 8)
    }

    @Test
    fun classifyFailureCoversNetworkCategories() {
        assertEquals(FailureKind.DNS, classifyFailure(messageHint = "ENOTFOUND api.example"))
        assertEquals(FailureKind.TLS, classifyFailure(messageHint = "TLS handshake failed: certificate"))
        assertEquals(FailureKind.TIMEOUT, classifyFailure(messageHint = "request timed out"))
        assertEquals(FailureKind.AUTH, classifyFailure(status = 401))
        assertEquals(FailureKind.RATE_LIMIT, classifyFailure(status = 429))
        assertEquals(FailureKind.OFFLINE, classifyFailure(messageHint = "network offline"))
        assertEquals(FailureKind.RELAY_UNAVAILABLE, classifyFailure(messageHint = "TURN 701 allocation failed"))
        assertEquals(FailureKind.SERVER_STOPPING, classifyFailure(messageHint = "server stopping"))
    }

    @Test
    fun iceCandidateBufferQueuesDedupesAndBounds() {
        val buf = IceCandidateBuffer(3)
        val c1 = IceCandidateInit("candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host", "0", 0)
        val c2 = IceCandidateInit("candidate:2 1 tcp 1518280447 192.168.1.2 9 typ host tcptype active", "0", 0)
        assertEquals("queued", buf.add(c1))
        assertEquals("duplicate", buf.add(c1))
        assertEquals("queued", buf.add(c2))
        assertEquals("queued", buf.add(IceCandidateInit("candidate:3 1 udp 1 1.2.3.4 9 typ host", "0", 0)))
        assertEquals("overflow", buf.add(IceCandidateInit("candidate:4 1 udp 1 1.2.3.4 9 typ host", "0", 0)))
        assertFalse(buf.hasRemoteDescription)
        assertEquals(3, buf.size)
        val flushed = buf.markRemoteDescriptionReady()
        assertEquals(3, flushed.size)
        assertEquals(c1.candidate, flushed[0].candidate)
        assertEquals(c2.candidate, flushed[1].candidate)
        assertEquals(0, buf.size)
        assertTrue(buf.hasRemoteDescription)
    }

    @Test
    fun iceGatheringEvaluationDistinguishesTimeoutFailureAndUdpBlocked() {
        val timeout = evaluateIceGathering(elapsedMs = 9000, timeoutMs = 8000, candidates = emptyList())
        assertEquals("timeout", timeout.status)
        assertEquals(FailureKind.TIMEOUT, timeout.failure)
        val failed = evaluateIceGathering(elapsedMs = 100, timeoutMs = 8000, candidates = emptyList(), failed = true, errorCode = 701)
        assertEquals("failed", failed.status)
        assertEquals(FailureKind.RELAY_UNAVAILABLE, failed.failure)
        val tcpOnly = evaluateIceGathering(
            elapsedMs = 200,
            timeoutMs = 8000,
            candidates = listOf("candidate:2 1 tcp 1518280447 10.0.0.2 9 typ host tcptype active"),
        )
        assertEquals("udp_blocked", tcpOnly.status)
        assertFalse(tcpOnly.hasUdp)
        assertTrue(tcpOnly.hasTcp)
        val okUdp = evaluateIceGathering(
            elapsedMs = 200,
            timeoutMs = 8000,
            candidates = listOf("candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host"),
        )
        assertEquals("pending", okUdp.status)
        assertEquals(TransportId.WEBRTC_TURN_UDP, candidateTransport("candidate:9 1 udp 1 1.2.3.4 9 typ relay raddr 0.0.0.0"))
        assertEquals(TransportId.WEBRTC_TURN_TCP, candidateTransport("candidate:9 1 tcp 1 1.2.3.4 9 typ relay tcptype active"))
        assertEquals(TransportId.WEBRTC_P2P_TCP, candidateTransport("candidate:9 1 tcp 1 1.2.3.4 9 typ host tcptype active"))
    }

    @Test
    fun retryDelayAndMediaStallPoliciesAreBounded() {
        assertEquals(500L, channelHttpRetryDelayMs(1, 0.5)!!)
        assertEquals(1000L, channelHttpRetryDelayMs(2, 0.5)!!)
        assertEquals(2000L, channelHttpRetryDelayMs(3, 0.5)!!)
        assertNull(channelHttpRetryDelayMs(0, 0.5))
        assertNull(channelHttpRetryDelayMs(4, 0.5))
        assertEquals(375L, channelHttpRetryDelayMs(1, 0.0)!!)
        assertEquals(625L, channelHttpRetryDelayMs(1, 1.0)!!)
        assertFalse(
            shouldRestartForMediaStall(
                now = 20_000,
                lastRtpAt = 12_000,
                mediaVerified = false,
                linked = true,
                mediaStallRestarts = 0,
                iceRestarts = 0,
                stallMs = 6000,
            ),
        )
        assertTrue(
            shouldRestartForMediaStall(
                now = 20_000,
                lastRtpAt = 12_000,
                mediaVerified = true,
                linked = true,
                mediaStallRestarts = 0,
                iceRestarts = 0,
                stallMs = 6000,
            ),
        )
        assertFalse(
            shouldRestartForMediaStall(
                now = 20_000,
                lastRtpAt = 12_000,
                mediaVerified = true,
                linked = true,
                mediaStallRestarts = 1,
                iceRestarts = 0,
                stallMs = 6000,
            ),
        )
        assertFalse(
            shouldRestartForMediaStall(
                now = 20_000,
                lastRtpAt = 12_000,
                mediaVerified = true,
                linked = true,
                mediaStallRestarts = 0,
                iceRestarts = 2,
                stallMs = 6000,
            ),
        )
    }

    @Test
    fun outboxPreservesFifoDedupesAndCapacity() {
        val box = MessageOutbox(maxItems = 2, maxDone = 3)
        assertTrue(box.enqueue("c1", "ch1", 100))
        assertFalse(box.enqueue("c1", "ch1", 100))
        assertTrue(box.enqueue("c2", "ch1", 101))
        // A full channel rejects the new message without poisoning its client_id.
        assertFalse(box.enqueue("c3", "ch1", 102))
        assertEquals(listOf("c1", "c2"), box.pending("ch1").map { it.clientId })
        box.markAttempt("c1", 110)
        assertEquals(1, box.pending("ch1")[0].attempts)
        assertEquals("accepted", box.ack("c2", 22, "ch1"))
        assertEquals("duplicate", box.ack("c2", 22, "ch1"))
        assertEquals("accepted", box.ack("c1", 21, "ch1"))
        assertEquals("duplicate", box.ack("c1", 21, "ch1"))
        assertTrue(box.pending("ch1").isEmpty())
        assertFalse(box.enqueue("c1", "ch1", 200))
        assertTrue(box.enqueue("c3", "ch1", 201))
        assertEquals(1, box.size())
        assertEquals(1, box.stats().first)
    }

    @Test
    fun softDegradedFallbackFailsOverToViableTurn() {
        val clock = Clock()
        val turnUrls = listOf("turn:relay.example:3478?transport=udp")
        val m = clock.manager(
            input = CapabilityInput(
                secureEndpoint = true,
                webrtc = true,
                turnUrls = turnUrls,
                relayAuthorized = true,
            ),
        )
        m.record(good(TransportId.WEBRTC_P2P_TCP, AtiService.VOICE, bytes = 8000, packets = 60))
        m.record(good(TransportId.WEBRTC_TURN_UDP, AtiService.VOICE, bytes = 8000, packets = 60))
        m.record(
            AtiObservation(
                transport = TransportId.WEBRTC_P2P_UDP,
                service = AtiService.VOICE,
                success = false,
                failure = FailureKind.UDP_BLOCKED,
            ),
        )
        assertEquals(TransportId.WEBRTC_P2P_TCP, m.getDecision(AtiService.VOICE).transport)
        assertEquals(MachineState.FAILOVER, m.getDecision(AtiService.VOICE).state)
        // Direct TCP degrades softly (below failBelow, above emergencyBelow).
        m.record(
            AtiObservation(
                transport = TransportId.WEBRTC_P2P_TCP,
                service = AtiService.VOICE,
                success = true,
                latencyMs = 600.0,
                jitterMs = 60.0,
                packetLoss = 0.06,
                throughputKbps = 300.0,
                bytes = 8000,
                packets = 60,
            ),
        )
        val score = m.getHealth(AtiService.VOICE, TransportId.WEBRTC_P2P_TCP).score
        assertTrue("expected soft-degrade score 30..55, got $score", score < 55.0 && score >= 30.0)
        assertEquals(TransportId.WEBRTC_P2P_TCP, m.getDecision(AtiService.VOICE).transport)
        clock.advance(1000)
        m.tick()
        assertEquals(TransportId.WEBRTC_P2P_TCP, m.getDecision(AtiService.VOICE).transport)
        clock.advance(2000)
        m.tick()
        val d = m.getDecision(AtiService.VOICE)
        assertEquals(TransportId.WEBRTC_TURN_UDP, d.transport)
        assertEquals(MachineState.FAILOVER, d.state)
        assertEquals(TransportId.WEBRTC_P2P_UDP, d.fallbackFrom)
        assertEquals("degraded", d.fallbackReason)
    }

    @Test
    fun softDegradedFallbackDoesNotBypassPreferredRecoveryHysteresis() {
        val clock = Clock()
        val m = clock.manager()
        m.record(good(TransportId.WEBRTC_P2P_TCP, AtiService.VOICE, bytes = 8000, packets = 60))
        m.record(
            AtiObservation(
                transport = TransportId.WEBRTC_P2P_UDP,
                service = AtiService.VOICE,
                success = false,
                failure = FailureKind.UDP_BLOCKED,
            ),
        )
        assertEquals(TransportId.WEBRTC_P2P_TCP, m.getDecision(AtiService.VOICE).transport)
        // Preferred recovers to a middling score: viable, but below recoverAbove.
        m.record(
            AtiObservation(
                transport = TransportId.WEBRTC_P2P_UDP,
                service = AtiService.VOICE,
                success = true,
                latencyMs = 500.0,
                jitterMs = 25.0,
                packetLoss = 0.03,
                throughputKbps = 300.0,
                bytes = 8000,
                packets = 60,
            ),
        )
        val mid = m.getHealth(AtiService.VOICE, TransportId.WEBRTC_P2P_UDP).score
        assertTrue("expected mid score 55..78, got $mid", mid >= 55.0 && mid < 78.0)
        m.record(
            AtiObservation(
                transport = TransportId.WEBRTC_P2P_TCP,
                service = AtiService.VOICE,
                success = true,
                latencyMs = 600.0,
                jitterMs = 60.0,
                packetLoss = 0.06,
                throughputKbps = 300.0,
                bytes = 8000,
                packets = 60,
            ),
        )
        clock.advance(6000)
        m.tick()
        var d = m.getDecision(AtiService.VOICE)
        assertEquals(TransportId.WEBRTC_P2P_TCP, d.transport)
        assertEquals("degraded:soft", d.reason)
        // Once preferred clears recoverAbove (cooldown/dwell elapsed), it recovers.
        m.record(good(TransportId.WEBRTC_P2P_UDP, AtiService.VOICE, bytes = 8000, packets = 60))
        d = m.getDecision(AtiService.VOICE)
        assertEquals(TransportId.WEBRTC_P2P_UDP, d.transport)
        assertEquals(MachineState.ACTIVE, d.state)
        assertEquals("recovered:preferred", d.reason)
    }

    @Test
    fun dynamicTurnCapabilityRestoreRebuildsSupportedHealth() {
        val m = Clock().manager()
        m.record(good(TransportId.WEBRTC_TURN_UDP, AtiService.VOICE, bytes = 9000, packets = 50))
        var h = m.getHealth(AtiService.VOICE, TransportId.WEBRTC_TURN_UDP)
        assertFalse(h.supported)
        assertEquals("down", h.quality)
        val urls = listOf("turn:relay.example:3478?transport=udp")
        val enabled = CapabilityInput(secureEndpoint = true, webrtc = true, turnUrls = urls, relayAuthorized = true)
        // Restoring with no retained samples yields clean supported unknown health.
        m.updateCapabilities(enabled)
        h = m.getHealth(AtiService.VOICE, TransportId.WEBRTC_TURN_UDP)
        assertTrue(h.supported)
        assertFalse(h.available)
        assertEquals("unknown", h.quality)
        assertNull(h.lastFailure)
        assertNull(h.detail)
        // Retained real observations are recomputed when the capability returns.
        m.record(good(TransportId.WEBRTC_TURN_UDP, AtiService.VOICE, bytes = 9000, packets = 50))
        assertEquals("good", m.getHealth(AtiService.VOICE, TransportId.WEBRTC_TURN_UDP).quality)
        m.updateCapabilities(CapabilityInput(secureEndpoint = true, webrtc = true, turnUrls = emptyList(), relayAuthorized = false))
        h = m.getHealth(AtiService.VOICE, TransportId.WEBRTC_TURN_UDP)
        assertFalse(h.supported)
        assertEquals("down", h.quality)
        m.updateCapabilities(enabled)
        h = m.getHealth(AtiService.VOICE, TransportId.WEBRTC_TURN_UDP)
        assertTrue(h.supported)
        assertTrue(h.available)
        assertTrue(h.mediaVerified)
        assertEquals("good", h.quality)
        assertTrue(h.score > 0.0)
        assertNull(h.lastFailure)
    }

    @Test
    fun outboxReleasesSeenIdsOnAckWhileRetainingBoundedDoneDedupe() {
        val box = MessageOutbox(maxItems = 10, maxDone = 2)
        for (id in listOf("a", "b", "c")) {
            assertTrue(box.enqueue(id, "ch", 1))
            assertEquals("accepted", box.ack(id, id[0].code.toLong(), "ch"))
        }
        // b and c remain in the done window; a was evicted and its seen entry released.
        assertFalse(box.enqueue("c", "ch", 2))
        assertTrue(box.enqueue("a", "ch", 2))
        assertEquals("accepted", box.ack("a", 100, "ch"))
    }

    @Test
    fun mediaParserSelectsPairAndReadsRtpAndDtlsSrtp() {
        val entries = listOf(
            ManifestEntry(
                "T1", "transport",
                mapOf("dtlsState" to "connected", "srtpCipher" to "AES_CM_128_HMAC_SHA1_80", "dtlsCipher" to "TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256", "tlsVersion" to "FEFD"),
            ),
            ManifestEntry("CP_FAIL", "candidate-pair", mapOf("state" to "failed", "protocol" to "udp")),
            ManifestEntry("CP_OK", "candidate-pair", mapOf("selected" to true, "state" to "succeeded", "protocol" to "tcp", "localCandidateId" to "L1", "remoteCandidateId" to "R1", "currentRoundTripTime" to 0.085)),
            ManifestEntry("L1", "local-candidate", mapOf("candidateType" to "host", "protocol" to "tcp")),
            ManifestEntry("R1", "remote-candidate", mapOf("candidateType" to "srflx", "protocol" to "tcp")),
            ManifestEntry("A", "inbound-rtp", mapOf("kind" to "audio", "bytesReceived" to 4200L, "packetsReceived" to 40L, "packetsLost" to 1L, "jitter" to 0.012)),
            ManifestEntry("V", "inbound-rtp", mapOf("kind" to "video", "bytesReceived" to 20000L, "packetsReceived" to 100L, "packetsLost" to 2L, "jitter" to 0.025)),
        )
        val parsed = parsePeerMediaReport(entries)
        assertEquals("host->srflx (tcp)", parsed.selectedPair)
        assertEquals("succeeded", parsed.selectedPairState)
        assertFalse(parsed.candidatePairFailed)
        assertEquals(TransportId.WEBRTC_P2P_TCP, parsed.mediaTransport)
        assertEquals("host", parsed.localCandidateType)
        assertEquals("srflx", parsed.remoteCandidateType)
        assertEquals("tcp", parsed.candidateProtocol)
        assertEquals(85.0, parsed.rttMs!!, 0.0001)
        assertEquals(4200L, parsed.audio.bytesReceived)
        assertEquals(40L, parsed.audio.packetsReceived)
        assertEquals(1L, parsed.audio.packetsLost)
        assertEquals(12.0, parsed.audio.jitterMs, 0.0001)
        assertEquals(20000L, parsed.video.bytesReceived)
        assertEquals(100L, parsed.video.packetsReceived)
        assertEquals("verified", parsed.encryption.status)
        assertEquals("AES_CM_128_HMAC_SHA1_80", parsed.encryption.srtpCipher)
        assertEquals("DTLS 1.2", parsed.encryption.tlsVersion)
        assertTrue(isMediaVerified(parsed))
    }

    @Test
    fun mediaParserOnlyUsesSelectedPairForFailureAndRtpGating() {
        val entries = listOf(
            ManifestEntry("CP_OK", "candidate-pair", mapOf("selected" to true, "state" to "succeeded", "protocol" to "udp", "localCandidateId" to "L1", "remoteCandidateId" to "R1")),
            ManifestEntry("CP_FAIL", "candidate-pair", mapOf("state" to "failed", "protocol" to "udp")),
            ManifestEntry("L1", "local-candidate", mapOf("candidateType" to "srflx", "protocol" to "udp")),
            ManifestEntry("R1", "remote-candidate", mapOf("candidateType" to "host", "protocol" to "udp")),
            ManifestEntry("A", "inbound-rtp", mapOf("kind" to "audio", "bytesReceived" to 0L, "packetsReceived" to 7L)),
        )
        val parsed = parsePeerMediaReport(entries)
        assertFalse("failed backup pair must not fail selected pair", parsed.candidatePairFailed)
        assertEquals(TransportId.WEBRTC_P2P_UDP, parsed.mediaTransport)
        assertEquals("unverified", parsed.encryption.status)
        assertFalse(isMediaVerified(parsed))

        val failed = parsePeerMediaReport(
            listOf(
                ManifestEntry("CP", "candidate-pair", mapOf("selected" to true, "state" to "failed", "protocol" to "udp")),
            ),
        )
        assertTrue(failed.candidatePairFailed)
        // The attempted path is still attributed so the failure is recorded on it.
        assertEquals(TransportId.WEBRTC_P2P_UDP, failed.mediaTransport)
    }

    @Test
    fun encryptionParserHandlesPendingConnectedUnsupportedAndLegacy() {
        assertEquals("unsupported", parsePeerMediaEncryption(null).status)
        val pending = parsePeerMediaEncryption(
            listOf(ManifestEntry("T", "transport", mapOf("dtlsState" to "connecting"))),
        )
        assertEquals("pending", pending.status)
        val connected = parsePeerMediaEncryption(
            listOf(ManifestEntry("T", "transport", mapOf("dtlsState" to "connected", "srtpCipher" to "AES_128_GCM"))),
        )
        assertEquals("verified", connected.status)
        val noCipher = parsePeerMediaEncryption(
            listOf(ManifestEntry("T", "transport", mapOf("dtlsState" to "connected"))),
        )
        assertEquals("unverified", noCipher.status)
        val legacy = parsePeerMediaEncryption(
            listOf(
                ManifestEntry("CP", "candidate-pair", mapOf("selected" to true, "state" to "succeeded")),
                ManifestEntry("T", "transport", mapOf("srtpCipher" to "AES_128_GCM")),
            ),
        )
        assertEquals("verified", legacy.status)
        assertEquals("unverified", parsePeerMediaEncryption(emptyList()).status)
    }

    @Test
    fun mediaTransportMappingCoversRelayAndProtocols() {
        assertEquals(TransportId.WEBRTC_P2P_UDP, mediaTransportFor("udp", "host", "srflx"))
        assertEquals(TransportId.WEBRTC_P2P_TCP, mediaTransportFor("tcp", "host", "host"))
        assertEquals(TransportId.WEBRTC_TURN_UDP, mediaTransportFor("udp", "relay", "host"))
        assertEquals(TransportId.WEBRTC_TURN_TCP, mediaTransportFor("tcp", "host", "relay"))
        assertNull(mediaTransportFor("", "host", "host"))
        assertEquals("DTLS 1.3", normalizeDtlsVersion("FEFC"))
        assertEquals("DTLS 1.2", normalizeDtlsVersion("FEFD"))
        assertEquals("FEFD-unrecognized", normalizeDtlsVersion("FEFD-unrecognized"))
        assertNull(normalizeDtlsVersion(null))
        assertNotNull(parseIceCandidate("candidate:1 1 udp 1 1.2.3.4 9 typ host").transport)
    }
}
