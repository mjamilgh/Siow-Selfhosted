package com.siow.mobile.data

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Pure JVM tests for the connectivity handover callback tracker. */
class DefaultNetworkTrackerTest {
    private class Net(val name: String)

    @Test
    fun staleOnLostDoesNotClearReplacementNetwork() {
        val tracker = DefaultNetworkTracker()
        val wifi = Net("wifi")
        val cell = Net("cell")
        tracker.onAvailable(wifi)
        // Handover: replacement becomes available before the old network's onLost.
        tracker.onAvailable(cell)
        assertFalse("stale onLost must be ignored", tracker.onLost(wifi))
        assertTrue(tracker.isCurrent(cell))
        assertTrue(tracker.onLost(cell))
        assertFalse(tracker.isCurrent(cell))
        assertFalse("duplicate onLost must be ignored", tracker.onLost(cell))
        assertFalse("old network loss remains stale", tracker.onLost(wifi))
    }

    @Test
    fun capabilityLossAppliesOnlyToCurrentNetwork() {
        val tracker = DefaultNetworkTracker()
        val old = Net("old")
        val current = Net("current")
        tracker.onAvailable(current)
        assertFalse("stale capability callback must not mark offline", tracker.isCurrent(old))
        assertTrue(tracker.isCurrent(current))
    }

    @Test
    fun currentNetworkCanBeLostAfterReplacement() {
        val tracker = DefaultNetworkTracker()
        val first = Net("first")
        val second = Net("second")
        tracker.onAvailable(first)
        tracker.onAvailable(second)
        assertTrue(tracker.onLost(second))
        assertFalse(tracker.isCurrent(second))
        // Re-available resets the current network and can be lost once more.
        tracker.onAvailable(first)
        assertTrue(tracker.isCurrent(first))
        assertTrue(tracker.onLost(first))
    }
}
