package com.siow.mobile.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.siow.mobile.data.AtiService
import com.siow.mobile.data.DiagnosticsSnapshot
import com.siow.mobile.data.PeerMediaDiagnostics
import com.siow.mobile.data.PeerMediaEncryption
import com.siow.mobile.data.TransportRuntime
import com.siow.mobile.voice.VoiceUiState
import java.util.Locale

@Composable
fun iceGatherLabel(status: String): String {
    val key = "voice.diag_gather_$status"
    val t = tr(key)
    return if (t == key) status else t
}

@Composable
fun encryptionLabel(status: String): String = when (status) {
    "verified" -> tr("voice.diag_enc_verified")
    "pending" -> tr("voice.diag_enc_pending")
    "unsupported" -> tr("voice.diag_enc_unsupported")
    else -> tr("voice.diag_enc_unverified")
}

private fun compactCount(n: Long): String = when {
    n >= 1_000_000 -> String.format(Locale.US, "%.1fM", n / 1_000_000.0)
    n >= 1_000 -> String.format(Locale.US, "%.1fk", n / 1_000.0)
    else -> n.toString()
}

/**
 * Read-only Connection Intelligence view for the Android client.
 *
 * Shows the same actionable state as the desktop panel: per-service selected
 * transport, fallback state, health candidates, recovery budget and recent
 * selection transitions. It never displays tokens, IP addresses or hostnames.
 */
@Composable
fun ConnectionIntelligenceDialog(
    snapshot: DiagnosticsSnapshot?,
    onDismiss: () -> Unit,
    voiceUi: VoiceUiState? = null,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = SiowColors.Surface,
        titleContentColor = SiowColors.Text,
        textContentColor = SiowColors.TextDim,
        shape = RoundedCornerShape(24.dp),
        title = {
            Text(
                tr("ati.title"),
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.SemiBold,
            )
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 480.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (snapshot == null) {
                    Text(
                        tr("ati.no_data"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = SiowColors.Muted,
                    )
                } else {
                    IntelLine(
                        label = tr("ati.transport_level"),
                        value = "${snapshot.levels.transport.state} — ${snapshot.levels.transport.detail}",
                    )
                    IntelLine(
                        label = tr("ati.app_level"),
                        value = "${snapshot.levels.app.state} · ${tr("ati.messaging")}: " +
                            "${snapshot.levels.app.activeMessagingTransport?.wire ?: tr("ati.none")} · " +
                            "${tr("ati.presence")}: ${snapshot.levels.app.activePresenceTransport?.wire ?: tr("ati.none")}",
                    )
                    IntelLine(
                        label = tr("ati.media_level"),
                        value = "${snapshot.levels.media.state} · ${tr("ati.voice")}: " +
                            "${snapshot.levels.media.activeVoiceTransport?.wire ?: tr("ati.none")} · " +
                            "${tr("ati.screen")}: ${snapshot.levels.media.activeScreenTransport?.wire ?: tr("ati.none")} · " +
                            "${tr("ati.rtp_verified")}: ${if (snapshot.levels.media.verifiedByRtp) tr("ati.yes") else tr("ati.no")}",
                    )
                    Text(
                        tr("ati.services"),
                        style = MaterialTheme.typography.titleSmall,
                        color = SiowColors.Text,
                    )
                    for (svc in AtiService.values()) {
                        val d = snapshot.services[svc] ?: continue
                        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                "${svc.wire}: ${d.transport?.wire ?: tr("ati.none")} (${d.state.wire})",
                                style = MaterialTheme.typography.labelLarge,
                                color = SiowColors.Text,
                            )
                            Text(
                                d.reason + if (d.fallbackActive) {
                                    " · ${tr("ati.fallback")}: ${d.fallbackFrom?.wire ?: "?"} (${d.fallbackReason ?: "-"})"
                                } else "",
                                style = MaterialTheme.typography.bodySmall,
                                color = SiowColors.Muted,
                            )
                            val rec = d.recovery
                            if (rec.status != "not_needed") {
                                Text(
                                    "${tr("ati.recovery")}: ${rec.status} · ${tr("ati.attempt")} ${rec.attempt} · " +
                                        "${tr("ati.budget")} ${rec.budgetRemaining}" +
                                        (rec.nextRetryAt?.let { " · ${tr("ati.next_retry")} ${it}" } ?: ""),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = SiowColors.Muted,
                                )
                            }
                            for (c in d.candidates) {
                                val score = String.format(Locale.US, "%.0f", c.score)
                                val suffix = if (!c.supported) " (${c.supportedReason ?: "unsupported"})" else ""
                                Text(
                                    "  ${c.transport.wire}: ${c.quality} $score$suffix",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (c.supported) SiowColors.TextDim else SiowColors.Muted,
                                )
                            }
                        }
                    }
                    val hist = try {
                        TransportRuntime.history(AtiService.MESSAGING)
                    } catch (_: Throwable) {
                        emptyList()
                    }
                    if (hist.isNotEmpty()) {
                        Text(
                            tr("ati.history"),
                            style = MaterialTheme.typography.titleSmall,
                            color = SiowColors.Text,
                        )
                        for (h in hist.takeLast(6)) {
                            Text(
                                "${h.from?.wire ?: "-"} → ${h.to?.wire ?: "-"} · ${h.reason}",
                                style = MaterialTheme.typography.labelSmall,
                                color = SiowColors.Muted,
                            )
                        }
                    }
                }
                if (voiceUi != null) {
                    val ids = (voiceUi.peerStates.keys + voiceUi.peerMedia.keys + voiceUi.peerEncryption.keys)
                        .filter { it.isNotBlank() }
                        .distinct()
                    Text(
                        tr("voice.diag_peer_media"),
                        style = MaterialTheme.typography.titleSmall,
                        color = SiowColors.Text,
                    )
                    if (ids.isEmpty()) {
                        Text(
                            tr("voice.diag_no_peers"),
                            style = MaterialTheme.typography.bodySmall,
                            color = SiowColors.Muted,
                        )
                    }
                    for (pid in ids) {
                        PeerMediaCard(
                            peerId = pid,
                            state = voiceUi.peerStates[pid],
                            media = voiceUi.peerMedia[pid],
                            encryption = voiceUi.peerEncryption[pid],
                        )
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) {
                Text(tr("close"), color = SiowColors.Accent2, fontWeight = FontWeight.SemiBold)
            }
        },
    )
}

@Composable
private fun IntelLine(label: String, value: String) {
    Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(label, style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted)
        Text(value, style = MaterialTheme.typography.bodyMedium, color = SiowColors.TextDim)
    }
}

@Composable
private fun PeerMediaCard(
    peerId: String,
    state: String?,
    media: PeerMediaDiagnostics?,
    encryption: PeerMediaEncryption?,
) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            "Peer ${peerId.take(8)}" + (state?.let { " · $it" } ?: ""),
            style = MaterialTheme.typography.labelLarge,
            color = SiowColors.Text,
        )
        if (media != null) {
            Text(
                "${tr("voice.diag_sig")}: ${media.connectionState} / ${media.iceConnectionState}",
                style = MaterialTheme.typography.labelSmall,
                color = SiowColors.Muted,
            )
            Text(
                "${tr("voice.diag_transport")}: ${media.transport?.wire ?: tr("voice.diag_unknown")} · " +
                    "${tr("voice.diag_pair")}: ${media.selectedPair ?: tr("voice.diag_none")}",
                style = MaterialTheme.typography.labelSmall,
                color = SiowColors.Muted,
            )
            val gatherMs = media.iceGatheringMs?.let { " (${it} ms)" } ?: ""
            val gatherErr = media.iceGatherError?.let { " · ${tr("voice.diag_ice_error")} $it" } ?: ""
            Text(
                "${tr("voice.diag_gather")}: ${iceGatherLabel(media.iceGathering)}$gatherMs$gatherErr" +
                    " · ${tr("voice.diag_restarts")}: ${media.restartCount}",
                style = MaterialTheme.typography.labelSmall,
                color = SiowColors.Muted,
            )
            Text(
                "${tr("voice.diag_rtp")}: " +
                    (if (media.mediaVerified) tr("voice.diag_rtp_ok") else tr("voice.diag_rtp_wait")),
                style = MaterialTheme.typography.labelSmall,
                color = if (media.mediaVerified) SiowColors.Success else SiowColors.Warning,
            )
            Text(
                "${tr("voice.diag_audio")}: ${compactCount(media.audio.bytesReceived + media.audio.bytesSent)} B / " +
                    "${compactCount(media.audio.packetsReceived + media.audio.packetsSent)} pkt · " +
                    "${tr("voice.diag_video")}: ${compactCount(media.video.bytesReceived + media.video.bytesSent)} B / " +
                    "${compactCount(media.video.packetsReceived + media.video.packetsSent)} pkt",
                style = MaterialTheme.typography.labelSmall,
                color = SiowColors.Muted,
            )
            if (!media.lastError.isNullOrBlank()) {
                Text(
                    "${tr("voice.diag_last_error")}: ${media.lastError}",
                    style = MaterialTheme.typography.labelSmall,
                    color = SiowColors.Warning,
                )
            }
        }
        if (encryption != null) {
            val extras = listOfNotNull(
                encryption.tlsVersion,
                encryption.srtpCipher,
                encryption.dtlsCipher,
            ).joinToString(" · ")
            Text(
                "${tr("voice.diag_dtls")}: ${encryptionLabel(encryption.status)}" +
                    (if (extras.isNotEmpty()) " · $extras" else ""),
                style = MaterialTheme.typography.labelSmall,
                color = if (encryption.status == "verified") SiowColors.Success else SiowColors.Muted,
            )
        }
    }
}
