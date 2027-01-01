#!/usr/bin/env node
// Threshold checks for the live ping quality helper used by the sidebar pill.
// Node 24 can import the TypeScript module directly (type stripping).
import { pingQuality, initialPingState, PING_GOOD_BELOW_MS, PING_FAIR_MAX_MS } from "../src/lib/ping.ts";

function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`ASSERTION FAILED: ${message} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`);
  }
}

assertEqual(PING_GOOD_BELOW_MS, 100, "green threshold is < 100 ms");
assertEqual(PING_FAIR_MAX_MS, 200, "yellow range is 100-200 ms (inclusive)");

assertEqual(pingQuality(null), "none", "null -> unavailable");
assertEqual(pingQuality(Number.NaN), "none", "NaN -> unavailable");
assertEqual(pingQuality(-1), "none", "negative -> unavailable");
assertEqual(pingQuality(0), "good", "0 ms -> green");
assertEqual(pingQuality(99), "good", "99 ms -> green");
assertEqual(pingQuality(99.9), "good", "99.9 ms -> green");
assertEqual(pingQuality(100), "fair", "100 ms -> yellow");
assertEqual(pingQuality(150), "fair", "150 ms -> yellow");
assertEqual(pingQuality(200), "fair", "200 ms -> yellow");
assertEqual(pingQuality(200.1), "poor", "200.1 ms -> red");
assertEqual(pingQuality(201), "poor", "201 ms -> red");
assertEqual(pingQuality(5000), "poor", "5000 ms -> red");

const initial = initialPingState();
assertEqual(initial.status, "unavailable", "initial ping status unavailable");
assertEqual(initial.rttMs, null, "initial ping RTT null");

console.log("ping unit thresholds: 17/17 checks passed (green <100, yellow 100-200, red >200, -- ms unavailable)");
