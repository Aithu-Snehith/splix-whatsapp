/**
 * Unit tests for reconnect backoff math. Run: npm test
 */
import assert from "node:assert/strict";
import { backoffDelayMs } from "./backoff.js";

// attempt 0 stays near the 1s base (±20% jitter)
for (let i = 0; i < 30; i++) {
  const d = backoffDelayMs(0);
  assert.ok(d >= 800 && d <= 1200, `attempt 0 delay ${d}ms out of [800,1200]`);
}

// delay grows with attempt number
assert.ok(backoffDelayMs(3) > backoffDelayMs(0));
assert.ok(backoffDelayMs(5) > backoffDelayMs(3));

// large attempt counts stay capped at 30s (+20% jitter), never runaway
for (let i = 0; i < 30; i++) {
  const d = backoffDelayMs(20);
  assert.ok(d <= 36_000, `attempt 20 delay ${d}ms exceeded 30s cap + jitter`);
  assert.ok(d >= 24_000, `attempt 20 delay ${d}ms fell below 30s cap - jitter`);
}

// never negative, never zero for attempt 0
assert.ok(backoffDelayMs(0) > 0);

console.log("backoff.test.ts passed");
