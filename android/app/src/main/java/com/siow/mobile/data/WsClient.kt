package com.siow.mobile.data

import android.os.SystemClock
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import kotlin.random.Random

/**
 * WebSocket transport with the same reliability contract as the desktop client:
 * heartbeat `ping`/`pong` every 3 s with a 10 s watchdog, exponential reconnect
 * backoff (1 s .. 15 s with jitter), and single-flight socket handling so stale
 * callbacks can never open duplicate connections. All listener callbacks are
 * delivered on the scope's dispatcher (the main thread).
 */
class WsClient(
    private val scope: CoroutineScope,
    private val listener: Listener,
) {
    interface Listener {
        fun onWsConnecting(attempt: Int)
        fun onWsOpen()
        fun onWsEvent(event: JSONObject)
        fun onWsDisconnected(reason: String, attempt: Int, retryDelayMs: Long)
        fun onWsLatency(ms: Long) {}
    }

    private var url: String? = null
    private var generation = 0
    private var attempt = 0
    private var stopped = true
    private var socket: WebSocket? = null
    private var pendingSocket: WebSocket? = null
    private var heartbeatJob: Job? = null
    private var reconnectJob: Job? = null
    private var connectTimeoutJob: Job? = null
    @Volatile
    private var lastPongAt = 0L
    @Volatile
    private var lastPingAt = 0L
    @Volatile
    private var lastPingId = ""
    private var pingSeq = 0

    val isOpen: Boolean get() = socket != null

    fun connect(wsUrl: String) {
        stopInternal()
        url = wsUrl
        stopped = false
        attempt = 0
        openSocket()
    }

    /** Drops the current socket (if any) and reconnects immediately, resetting backoff. */
    fun reconnectNow() {
        if (stopped) return
        generation++
        reconnectJob?.cancel(); reconnectJob = null
        heartbeatJob?.cancel(); heartbeatJob = null
        connectTimeoutJob?.cancel(); connectTimeoutJob = null
        val ps = pendingSocket; pendingSocket = null
        val s = socket; socket = null
        try { ps?.cancel() } catch (_: Throwable) {}
        try { s?.cancel() } catch (_: Throwable) {}
        attempt = 0
        openSocket()
    }

    /** Resets the backoff once the server's `hello` snapshot arrived. */
    fun notifyHealthy() {
        attempt = 0
        TransportRuntime.recordWsObservation(ok = true, detail = "hello")
    }

    fun send(obj: JSONObject): Boolean {
        val s = socket ?: return false
        return try {
            s.send(obj.toString())
        } catch (_: Throwable) {
            false
        }
    }

    fun disconnect() {
        stopInternal()
    }

    private fun stopInternal() {
        stopped = true
        generation++
        reconnectJob?.cancel(); reconnectJob = null
        heartbeatJob?.cancel(); heartbeatJob = null
        connectTimeoutJob?.cancel(); connectTimeoutJob = null
        val ps = pendingSocket; pendingSocket = null
        val s = socket; socket = null
        try { ps?.cancel() } catch (_: Throwable) {}
        try { s?.close(1000, "client closed") } catch (_: Throwable) {}
    }

    private fun openSocket() {
        val u = url ?: return
        if (stopped) return
        val myGen = ++generation
        attempt += 1
        listener.onWsConnecting(attempt)
        val request = Request.Builder()
            .url(u)
            .header("User-Agent", ApiClient.USER_AGENT)
            .build()
        val ws = ApiClient.http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                scope.launch {
                    if (myGen != generation || stopped) {
                        try { webSocket.close(1000, "stale") } catch (_: Throwable) {}
                        return@launch
                    }
                    connectTimeoutJob?.cancel(); connectTimeoutJob = null
                    pendingSocket = null
                    socket = webSocket
                    lastPongAt = SystemClock.elapsedRealtime()
                    TransportRuntime.recordWsObservation(ok = true, detail = "ws open")
                    listener.onWsOpen()
                    startHeartbeat(myGen, webSocket)
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                val evt = parseJsonObject(text)
                scope.launch {
                    if (myGen != generation) return@launch
                    if (evt != null) {
                        if (evt.optStr("type") == "pong") {
                            val now = SystemClock.elapsedRealtime()
                            lastPongAt = now
                            val seq = evt.optStr("id")
                            var rtt: Long? = null
                            if (seq.isNotEmpty() && seq == lastPingId) {
                                val sent = lastPingAt
                                if (sent > 0 && now >= sent) {
                                    rtt = now - sent
                                    listener.onWsLatency(now - sent)
                                }
                            }
                            // Only an authenticated pong counts as a real WSS observation.
                            if (rtt != null) {
                                TransportRuntime.recordWsObservation(ok = true, rttMs = rtt, detail = "heartbeat pong")
                            }
                        }
                        listener.onWsEvent(evt)
                    }
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                try { webSocket.close(1000, null) } catch (_: Throwable) {}
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                scope.launch { handleClosed(myGen, reason.ifBlank { "connection closed ($code)" }, FailureKind.WS, false) }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                val msg = if (response != null) "HTTP ${response.code}" else (t.message ?: t.javaClass.simpleName)
                val kind = classifyFailure(t, status = response?.code ?: 0, messageHint = msg)
                val timeout = kind == FailureKind.TIMEOUT ||
                    t is java.net.SocketTimeoutException ||
                    msg.contains("timeout", ignoreCase = true)
                scope.launch { handleClosed(myGen, msg, if (kind == FailureKind.UNKNOWN) FailureKind.WS else kind, timeout) }
            }
        })
        pendingSocket = ws
        connectTimeoutJob?.cancel()
        connectTimeoutJob = scope.launch {
            delay(12_000)
            if (myGen != generation || stopped || socket != null) return@launch
            TransportRuntime.recordWsObservation(ok = false, failure = FailureKind.TIMEOUT, timeout = true, detail = "connect timeout")
            try { ws.cancel() } catch (_: Throwable) {}
            pendingSocket = null
            handleClosed(myGen, "connect timeout", FailureKind.TIMEOUT, true, alreadyRecorded = true)
        }
    }

    private fun startHeartbeat(myGen: Int, webSocket: WebSocket) {
        heartbeatJob?.cancel()
        heartbeatJob = scope.launch {
            while (isActive && myGen == generation && !stopped) {
                delay(3000)
                if (myGen != generation) break
                val now = SystemClock.elapsedRealtime()
                if (now - lastPongAt > 10_000) {
                    // Missed heartbeat replies: drop the socket and reconnect.
                    TransportRuntime.recordWsObservation(
                        ok = false,
                        failure = FailureKind.TIMEOUT,
                        timeout = true,
                        detail = "heartbeat timeout",
                    )
                    try { webSocket.cancel() } catch (_: Throwable) {}
                    handleClosed(myGen, "heartbeat timeout", FailureKind.TIMEOUT, true, alreadyRecorded = true)
                    break
                }
                pingSeq += 1
                val pingId = "a$pingSeq-${now % 100000}"
                val ping = JSONObject().put("type", "ping").put("id", pingId)
                lastPingAt = now
                lastPingId = pingId
                try {
                    webSocket.send(ping.toString())
                } catch (_: Throwable) {
                    break
                }
            }
        }
    }

    private fun handleClosed(
        myGen: Int,
        reason: String,
        failure: FailureKind = FailureKind.WS,
        timeout: Boolean = false,
        alreadyRecorded: Boolean = false,
    ) {
        if (myGen != generation) return
        generation++
        heartbeatJob?.cancel(); heartbeatJob = null
        connectTimeoutJob?.cancel(); connectTimeoutJob = null
        socket = null
        pendingSocket = null
        if (stopped) return
        if (!alreadyRecorded) {
            TransportRuntime.recordWsObservation(
                ok = false,
                failure = failure,
                timeout = timeout,
                detail = reason,
            )
        }
        val delayMs = scheduleReconnect(reason)
        listener.onWsDisconnected(reason, attempt, delayMs)
    }

    private fun scheduleReconnect(reason: String): Long {
        val exp = 1000L * (1L shl minOf(attempt - 1, 4).coerceAtLeast(0))
        val base = minOf(15000L, exp.coerceAtLeast(1000L))
        val delayMs = base + Random.nextLong(0, 400)
        reconnectJob?.cancel()
        reconnectJob = scope.launch {
            delay(delayMs)
            if (!stopped) openSocket()
        }
        return delayMs
    }
}
