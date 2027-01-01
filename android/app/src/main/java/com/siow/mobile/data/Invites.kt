package com.siow.mobile.data

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * Invitation input parsing shared by registration flows.
 *
 * Accepts a raw 8-character code or an invitation link for the target server
 * (`/invite/<CODE>`, `/register/<CODE>`, `/register?invite=<CODE>`). Links for
 * any other origin (for example the self-hosted server when talking to Cloud)
 * are rejected as belonging to a different server.
 */
object Invites {
    private val CODE_RE = Regex("^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$")
    private val SCHEME_RE = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*:")
    private val HOST_PORT_RE = Regex("^[a-zA-Z0-9.-]+:\\d+(/|$)")
    private val WHITESPACE_RE = Regex("\\s")

    sealed class ParseResult {
        data class Ok(val code: String) : ParseResult()
        data class Error(val reason: String) : ParseResult()
    }

    fun normalizeCode(raw: String): String? {
        val code = raw.trim().uppercase()
        return if (CODE_RE.matches(code)) code else null
    }

    private fun sameOrigin(a: HttpUrl, b: HttpUrl): Boolean =
        a.scheme == b.scheme && a.host == b.host && a.port == b.port

    private fun codeFromUrl(url: HttpUrl): String? {
        val segs = url.pathSegments.filter { it.isNotEmpty() }
        if (segs.size == 2 && (segs[0].equals("invite", ignoreCase = true) || segs[0].equals("register", ignoreCase = true))) {
            return normalizeCode(segs[1])
        }
        if (segs.size == 1 && segs[0].equals("register", ignoreCase = true)) {
            val q = url.queryParameter("invite") ?: url.queryParameter("invite_code")
            return if (q != null) normalizeCode(q) else null
        }
        return null
    }

    fun parse(raw: String, serverBaseUrl: String): ParseResult {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ParseResult.Error("empty")
        val base = try {
            Endpoints.normalizeServerUrl(serverBaseUrl).toHttpUrlOrNull()
        } catch (_: Throwable) {
            null
        } ?: return ParseResult.Error("invalid")

        val target: HttpUrl? = when {
            trimmed.startsWith("/") -> base.resolve(trimmed)
            trimmed.contains("://") -> {
                val lower = trimmed.lowercase()
                if (!lower.startsWith("https://") && !lower.startsWith("http://")) return ParseResult.Error("invalid")
                trimmed.toHttpUrlOrNull()
            }
            HOST_PORT_RE.containsMatchIn(trimmed) -> {
                if (!trimmed.contains("/")) return ParseResult.Error("invalid")
                "https://$trimmed".toHttpUrlOrNull()
            }
            SCHEME_RE.containsMatchIn(trimmed) -> return ParseResult.Error("invalid")
            trimmed.contains("/") && !WHITESPACE_RE.containsMatchIn(trimmed) -> "https://$trimmed".toHttpUrlOrNull()
            else -> null
        }

        if (target != null) {
            if (!sameOrigin(target, base)) return ParseResult.Error("wrong_server")
            val code = codeFromUrl(target) ?: return ParseResult.Error("invalid")
            return ParseResult.Ok(code)
        }

        val code = normalizeCode(trimmed) ?: return ParseResult.Error("invalid")
        return ParseResult.Ok(code)
    }
}
