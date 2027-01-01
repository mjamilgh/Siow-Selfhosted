package com.siow.mobile.util

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import java.io.File
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt

data class PickedFile(val file: File, val name: String, val mime: String, val size: Long)

object Files {
    private const val MAX_CACHE_COPY = 250L * 1024 * 1024

    /** Copies a content Uri into app cache (streamed, bounded) and resolves its display name and MIME. */
    fun copyUriToCache(context: Context, uri: Uri): PickedFile {
        val resolver = context.contentResolver
        var name = "file"
        var size = -1L
        try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameIdx >= 0 && !c.isNull(nameIdx)) name = c.getString(nameIdx) ?: name
                    val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
                    if (sizeIdx >= 0 && !c.isNull(sizeIdx)) size = c.getLong(sizeIdx)
                }
            }
        } catch (_: Throwable) {
        }
        name = sanitizeFilename(name)
        var mime = resolver.getType(uri) ?: "application/octet-stream"
        if (mime == "application/octet-stream") {
            val ext = name.substringAfterLast('.', "").lowercase()
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)?.let { mime = it }
        }
        if (size > MAX_CACHE_COPY) throw IllegalArgumentException("file is too large")
        val dir = File(context.cacheDir, "uploads").apply { mkdirs() }
        // Clean stale uploads older than a day.
        try {
            val cutoff = System.currentTimeMillis() - 24 * 3600 * 1000L
            dir.listFiles()?.forEach { if (it.lastModified() < cutoff) it.delete() }
        } catch (_: Throwable) {
        }
        val out = File(dir, "up_${System.currentTimeMillis()}_${abs(name.hashCode())}")
        resolver.openInputStream(uri)?.use { input ->
            out.outputStream().use { output ->
                val buf = ByteArray(64 * 1024)
                var total = 0L
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    total += n
                    if (total > MAX_CACHE_COPY) throw IllegalArgumentException("file is too large")
                    output.write(buf, 0, n)
                }
            }
        } ?: throw IllegalArgumentException("cannot read file")
        return PickedFile(out, name, mime, out.length())
    }

    fun sanitizeFilename(raw: String): String {
        var n = raw.replace('\\', '_').replace('/', '_')
        n = n.filter { it >= ' ' && it != '\u007f' }.trim().trim('.')
        if (n.isEmpty()) n = "file"
        if (n.length > 120) {
            val ext = n.substringAfterLast('.', "")
            n = if (ext.isNotEmpty() && ext.length <= 12) n.dropLast(ext.length + 1).take(100) + "." + ext else n.take(120)
        }
        return n
    }
}

object Fmt {
    fun bytes(n: Long): String {
        if (n < 0) return "0 B"
        if (n < 1024) return "$n B"
        val kb = n / 1024.0
        if (kb < 1024) return String.format(Locale.US, "%.1f KB", kb)
        val mb = kb / 1024.0
        if (mb < 1024) return String.format(Locale.US, "%.1f MB", mb)
        return String.format(Locale.US, "%.2f GB", mb / 1024.0)
    }

    fun duration(ms: Long): String {
        if (ms <= 0) return "0:00"
        val totalSec = (ms / 1000.0).roundToInt()
        val h = totalSec / 3600
        val m = (totalSec % 3600) / 60
        val s = totalSec % 60
        return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, s) else String.format(Locale.US, "%d:%02d", m, s)
    }

    fun durationLong(ms: Long): String {
        val totalSec = ms / 1000
        val h = totalSec / 3600
        val m = (totalSec % 3600) / 60
        return if (h > 0) String.format(Locale.US, "%d:%02d:%02d", h, m, totalSec % 60) else String.format(Locale.US, "%d:%02d", m, totalSec % 60)
    }

    private fun parseInstant(iso: String?): Instant? {
        if (iso.isNullOrBlank()) return null
        return try {
            OffsetDateTime.parse(iso).toInstant()
        } catch (_: Throwable) {
            try {
                Instant.parse(iso)
            } catch (_: Throwable) {
                try {
                    // Naive timestamps are treated as UTC.
                    java.time.LocalDateTime.parse(iso.replace(' ', 'T').trimEnd('Z')).toInstant(java.time.ZoneOffset.UTC)
                } catch (_: Throwable) {
                    null
                }
            }
        }
    }

    fun timeShort(iso: String?, zone: ZoneId = ZoneId.systemDefault()): String {
        val inst = parseInstant(iso) ?: return ""
        return DateTimeFormatter.ofPattern("HH:mm", Locale.US).withZone(zone).format(inst)
    }

    fun dateTime(iso: String?, zone: ZoneId = ZoneId.systemDefault()): String {
        val inst = parseInstant(iso) ?: return ""
        return DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm", Locale.US).withZone(zone).format(inst)
    }

    fun relativeDay(iso: String?, todayLabel: String, yesterdayLabel: String, zone: ZoneId = ZoneId.systemDefault()): String {
        val inst = parseInstant(iso) ?: return ""
        val date = inst.atZone(zone).toLocalDate()
        val now = java.time.LocalDate.now(zone)
        return when (date) {
            now -> todayLabel
            now.minusDays(1) -> yesterdayLabel
            else -> DateTimeFormatter.ofPattern("yyyy-MM-dd", Locale.US).format(date)
        }
    }

    fun lastSeenTodayLabel(iso: String?, zone: ZoneId = ZoneId.systemDefault()): Boolean {
        val inst = parseInstant(iso) ?: return false
        return inst.atZone(zone).toLocalDate() == java.time.LocalDate.now(zone)
    }

    fun dayKey(iso: String?, zone: ZoneId = ZoneId.systemDefault()): String {
        val inst = parseInstant(iso) ?: return ""
        return inst.atZone(zone).toLocalDate().toString()
    }

    fun unixSecondsNow(): Long = System.currentTimeMillis() / 1000
}

/** Masks/validates a `<@id>` mention or `<ce:id>` emoji token range; used by the message renderer. */
object TextTokens {
    private val tokenRe = Regex("<(@[A-Za-z0-9_\\-]{1,64}|ce:[A-Za-z0-9_\\-]{1,64})>")

    sealed class Token {
        data class Plain(val text: String) : Token()
        data class Mention(val userId: String) : Token()
        data class Emoji(val emojiId: String) : Token()
    }

    fun parse(text: String): List<Token> {
        if (!text.contains("<@") && !text.contains("<ce:")) return listOf(Token.Plain(text))
        val out = ArrayList<Token>()
        var last = 0
        for (m in tokenRe.findAll(text)) {
            if (m.range.first > last) out.add(Token.Plain(text.substring(last, m.range.first)))
            val inner = m.groupValues[1]
            if (inner.startsWith("ce:")) out.add(Token.Emoji(inner.removePrefix("ce:")))
            else out.add(Token.Mention(inner.removePrefix("@")))
            last = m.range.last + 1
        }
        if (last < text.length) out.add(Token.Plain(text.substring(last)))
        return out
    }
}
