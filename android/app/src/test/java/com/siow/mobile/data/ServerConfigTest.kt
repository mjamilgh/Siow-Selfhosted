package com.siow.mobile.data

import com.siow.mobile.BuildConfig
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pure JVM tests for user-chosen server addresses, HTTPS enforcement and
 * startup prefill precedence. No personal or hidden default endpoint exists.
 */
class ServerConfigTest {
    private fun assertInsecure(input: String) {
        try {
            Endpoints.normalizeServerUrl(input)
            throw AssertionError("expected insecure for $input")
        } catch (e: Endpoints.UrlError) {
            assertEquals("insecure", e.code)
        }
    }

    private fun assertInvalid(input: String) {
        try {
            Endpoints.normalizeServerUrl(input)
            throw AssertionError("expected invalid for $input")
        } catch (e: Endpoints.UrlError) {
            assertTrue(e.code == "invalid" || e.code == "empty")
        }
    }

    @Test
    fun normalizesUserEnteredHttpsAddresses() {
        assertEquals("https://chat.example.com:8787", Endpoints.normalizeServerUrl("chat.example.com:8787"))
        assertEquals("https://chat.example.com:8787", Endpoints.normalizeServerUrl("  https://chat.example.com:8787/  "))
        assertEquals("https://chat.example.com", Endpoints.normalizeServerUrl("https://chat.example.com:443"))
        assertEquals("https://192.168.1.20:8787", Endpoints.normalizeServerUrl("192.168.1.20:8787"))
        assertEquals("https://[fd00::10]:8787", Endpoints.normalizeServerUrl("https://[fd00::10]:8787"))
    }

    @Test
    fun loopbackHttpIsAllowedOnlyForDevelopment() {
        assertEquals("http://127.0.0.1:8787", Endpoints.normalizeServerUrl("http://127.0.0.1:8787"))
        assertEquals("http://localhost:8787", Endpoints.normalizeServerUrl("http://localhost:8787"))
        assertEquals("http://[::1]:8787", Endpoints.normalizeServerUrl("http://[::1]:8787"))
        assertInsecure("http://chat.example.com:8787")
        assertInsecure("http://192.168.1.20:8787")
        assertInsecure("http://10.0.0.5:8787")
    }

    @Test
    fun rejectsMalformedAndCredentialBearingAddresses() {
        assertInvalid("")
        assertInvalid("   ")
        assertInvalid("https://user:pass@chat.example.com:8787")
        assertInvalid("ftp://chat.example.com:8787")
        assertInvalid("https://chat example.com:8787")
        // Paths are not part of a Siow endpoint; only the origin is used.
        assertEquals("https://chat.example.com:8787", Endpoints.normalizeServerUrl("https://chat.example.com:8787/path"))
    }

    @Test
    fun legacyStoredHttpIsUpgradedOnSameHostWithoutRedirecting() {
        assertEquals("https://chat.example.com:8787", Endpoints.upgradeLegacyStoredEndpoint("http://chat.example.com:8787"))
        assertEquals("https://192.168.1.20:8787", Endpoints.upgradeLegacyStoredEndpoint("http://192.168.1.20:8787"))
        assertEquals("http://127.0.0.1:8787", Endpoints.upgradeLegacyStoredEndpoint("http://127.0.0.1:8787"))
        assertEquals("https://saved.example:9443", Endpoints.upgradeLegacyStoredEndpoint("https://saved.example:9443"))
        assertEquals("", Endpoints.upgradeLegacyStoredEndpoint(""))
        // Credential-bearing legacy values are left for validation to reject.
        assertEquals("http://user:pass@legacy.example:8787", Endpoints.upgradeLegacyStoredEndpoint("http://user:pass@legacy.example:8787"))
        assertNull(Endpoints.normalizeStoredEndpoint("http://user:pass@legacy.example:8787"))
    }

    @Test
    fun storedEndpointsArePreservedAndInvalidOnesBecomeNull() {
        assertEquals("https://saved.example:8787", Endpoints.normalizeStoredEndpoint("https://saved.example:8787/"))
        assertEquals("https://legacy.example:8787", Endpoints.normalizeStoredEndpoint("http://legacy.example:8787"))
        assertEquals("http://127.0.0.1:8787", Endpoints.normalizeStoredEndpoint("http://127.0.0.1:8787"))
        assertNull(Endpoints.normalizeStoredEndpoint(""))
        assertNull(Endpoints.normalizeStoredEndpoint("   "))
        assertNull(Endpoints.normalizeStoredEndpoint("not a url"))
    }

    @Test
    fun startupFieldPrefersSavedEndpointThenOptionalPrefillThenEmpty() {
        assertEquals(
            "https://saved.example:8787",
            Endpoints.startupServerField("https://saved.example:8787", "https://prefill.example:8787"),
        )
        assertEquals(
            "https://prefill.example:8787",
            Endpoints.startupServerField(null, "https://prefill.example:8787"),
        )
        assertEquals(
            "https://prefill.example:8787",
            Endpoints.startupServerField("not a url", "https://prefill.example:8787"),
        )
        assertEquals("", Endpoints.startupServerField(null, ""))
        assertEquals("", Endpoints.startupServerField("", ""))
        assertEquals("", Endpoints.startupServerField("not a url", ""))
    }

    @Test
    fun buildPrefillIsEmptyWhenUnconfigured() {
        val raw = BuildConfig.SIOW_SERVER_URL.trim()
        if (raw.isEmpty()) {
            assertEquals("", Endpoints.CONFIGURED_PREFILL)
        } else {
            assertEquals(Endpoints.normalizeServerUrl(raw), Endpoints.CONFIGURED_PREFILL)
        }
    }

    @Test
    fun websocketUsesTlsForHttpsAndLoopbackOnlyForPlainHttp() {
        assertEquals(
            "wss://chat.example.com:8787/ws?token=a+b",
            Endpoints.wsUrl("https://chat.example.com:8787", "a b"),
        )
        assertEquals(
            "ws://127.0.0.1:8787/ws?token=t",
            Endpoints.wsUrl("http://127.0.0.1:8787", "t"),
        )
        try {
            Endpoints.wsUrl("http://chat.example.com:8787", "t")
            throw AssertionError("expected insecure")
        } catch (e: Endpoints.UrlError) {
            assertEquals("insecure", e.code)
        }
    }
}
