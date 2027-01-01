package com.siow.mobile.data

import android.content.Context
import android.content.SharedPreferences
import com.siow.mobile.BuildConfig
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

object Endpoints {
    /**
     * Optional first-run prefill (`-PsiowServerUrl=https://...` or
     * `SIOW_SERVER_URL=https://...`). Empty when not configured or invalid.
     * It is only displayed in the connection form and is never auto-contacted
     * or used as a hidden fallback; users enter or keep their own server.
     */
    val CONFIGURED_PREFILL: String by lazy {
        val raw = BuildConfig.SIOW_SERVER_URL.trim()
        if (raw.isEmpty()) ""
        else try {
            normalizeServerUrl(raw)
        } catch (_: Throwable) {
            ""
        }
    }

    class UrlError(val code: String) : Exception(code)

    fun isLoopbackHost(hostname: String): Boolean {
        val h = hostname.trim().lowercase().trim('[', ']')
        if (h == "localhost" || h == "::1" || h == "0:0:0:0:0:0:0:1") return true
        val m = Regex("^127\\.(\\d{1,3})\\.(\\d{1,3})\\.(\\d{1,3})$").matchEntire(h) ?: return false
        return m.groupValues.drop(1).all { (it.toIntOrNull() ?: 300) <= 255 }
    }

    /**
     * Normalizes a Siow server address. Remote servers must use HTTPS; plain
     * HTTP is accepted only for loopback development addresses. No redirects
     * and no TLS bypasses are ever allowed.
     */
    fun normalizeServerUrl(input: String): String {
        val s = input.trim()
        if (s.isEmpty()) throw UrlError("empty")
        if (Regex("\\s").containsMatchIn(s)) throw UrlError("invalid")
        val withScheme = if (Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://").containsMatchIn(s)) s else "https://$s"
        val lower = withScheme.lowercase()
        if (!lower.startsWith("https://") && !lower.startsWith("http://")) throw UrlError("invalid")
        val url: HttpUrl = withScheme.toHttpUrlOrNull() ?: throw UrlError("invalid")
        if (url.username.isNotEmpty() || url.password.isNotEmpty()) throw UrlError("invalid")
        if (url.scheme == "http" && !isLoopbackHost(url.host)) throw UrlError("insecure")
        return "${url.scheme}://${url.hostPort()}"
    }

    fun HttpUrl.hostPort(): String = if (port == HttpUrl.defaultPort(scheme) && ((scheme == "https" && port == 443) || (scheme == "http" && port == 80))) {
        host
    } else if (host.contains(":")) {
        "[$host]:$port"
    } else {
        "$host:$port"
    }

    fun wsUrl(baseUrl: String, token: String): String {
        val url = normalizeServerUrl(baseUrl).toHttpUrlOrNull() ?: throw UrlError("invalid")
        val scheme = if (url.scheme == "https") "wss" else "ws"
        if (scheme == "ws" && !isLoopbackHost(url.host)) throw UrlError("insecure")
        val hostPort = if ((scheme == "wss" && url.port == 443) || (scheme == "ws" && url.port == 80)) {
            if (url.host.contains(":")) "[${url.host}]" else url.host
        } else if (url.host.contains(":")) {
            "[${url.host}]:${url.port}"
        } else {
            "${url.host}:${url.port}"
        }
        return "$scheme://$hostPort/ws?token=${java.net.URLEncoder.encode(token, "UTF-8")}"
    }

    /** Stored-settings migration: plaintext remote http:// values are upgraded, never contacted. */
    fun upgradeLegacyStoredEndpoint(raw: String): String {
        val s = raw.trim()
        if (s.isEmpty()) return s
        return try {
            if (!s.lowercase().startsWith("http://")) s
            else {
                val u = s.toHttpUrlOrNull() ?: return s
                if (u.username.isNotEmpty() || u.password.isNotEmpty()) return s
                if (isLoopbackHost(u.host)) s else "https://${u.hostPort()}"
            }
        } catch (_: Throwable) {
            s
        }
    }

    /**
     * Normalizes a stored/configured endpoint for use. Returns null when empty,
     * malformed, or violating HTTPS policy. Never rewrites to any other host.
     */
    fun normalizeStoredEndpoint(raw: String?): String? {
        val upgraded = upgradeLegacyStoredEndpoint(raw ?: return null)
        if (upgraded.isBlank()) return null
        return try {
            normalizeServerUrl(upgraded)
        } catch (_: Throwable) {
            null
        }
    }

    /**
     * Address shown in the connection form on launch: a valid saved endpoint
     * wins; otherwise the optional build prefill is shown (not contacted);
     * otherwise empty onboarding.
     */
    fun startupServerField(savedRaw: String?, prefill: String): String =
        normalizeStoredEndpoint(savedRaw) ?: normalizeStoredEndpoint(prefill) ?: ""
}

class Prefs(context: Context) {
    private val sp: SharedPreferences = context.getSharedPreferences("siow_prefs", Context.MODE_PRIVATE)

    /** Saved user-chosen server endpoint (empty when none was saved yet). */
    var serverUrl: String
        get() = Endpoints.upgradeLegacyStoredEndpoint(sp.getString("server_url", null) ?: "")
        set(v) = sp.edit().putString("server_url", v).apply()

    val hasSavedServerUrl: Boolean
        get() = (sp.getString("server_url", null) ?: "").isNotBlank()

    fun clearServerUrl() {
        sp.edit().remove("server_url").apply()
    }

    var token: String?
        get() = sp.getString("token", null)?.takeIf { it.isNotEmpty() }
        set(v) = sp.edit().apply { if (v == null) remove("token") else putString("token", v) }.apply()

    var sessionUserJson: String?
        get() = sp.getString("session_user", null)
        set(v) = sp.edit().apply { if (v == null) remove("session_user") else putString("session_user", v) }.apply()

    var sessionServerName: String
        get() = sp.getString("session_server_name", "") ?: ""
        set(v) = sp.edit().putString("session_server_name", v).apply()

    /** "fa" (default, RTL) or "en" (LTR). */
    var language: String
        get() = sp.getString("language", "fa") ?: "fa"
        set(v) = sp.edit().putString("language", v).apply()

    var lastUsername: String
        get() = sp.getString("last_username", "") ?: ""
        set(v) = sp.edit().putString("last_username", v).apply()

    var voiceMuted: Boolean
        get() = sp.getBoolean("voice_muted", false)
        set(v) = sp.edit().putBoolean("voice_muted", v).apply()

    var voiceDeafened: Boolean
        get() = sp.getBoolean("voice_deafened", false)
        set(v) = sp.edit().putBoolean("voice_deafened", v).apply()

    var voiceQuality: String
        get() = sp.getString("voice_quality", "balanced") ?: "balanced"
        set(v) = sp.edit().putString("voice_quality", v).apply()

    /** Whether background connection notifications should be shown. */
    var notificationsEnabled: Boolean
        get() = sp.getBoolean("notifications_enabled", true)
        set(v) = sp.edit().putBoolean("notifications_enabled", v).apply()

    var keepAliveInBackground: Boolean
        get() = sp.getBoolean("keep_alive_background", true)
        set(v) = sp.edit().putBoolean("keep_alive_background", v).apply()

    fun clearSession() {
        sp.edit().remove("token").remove("session_user").remove("session_server_name").apply()
    }
}
