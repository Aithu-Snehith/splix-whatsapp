/**
 * Exponential backoff with jitter for reconnect attempts. Kept as a pure
 * function so the delay math is testable without a live socket.
 */
const BASE_MS = 1_000;
const MAX_MS = 30_000;
const JITTER_RATIO = 0.2;

export function backoffDelayMs(attempt: number): number {
  const raw = Math.min(MAX_MS, BASE_MS * 2 ** Math.max(0, attempt));
  const jitter = raw * JITTER_RATIO * (Math.random() * 2 - 1);
  return Math.max(1, Math.round(raw + jitter));
}
