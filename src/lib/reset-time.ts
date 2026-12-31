/** How close a reset has to be to a whole window from now to count as "not running" (ms). */
const TOLERANCE_MS = 2 * 60 * 1000;

/** The lengths a quota window of the subscriptions can have, where the answer names none (ms). */
const COMMON_LENGTHS_MS = [5 * 60 * 60 * 1000, 7 * 24 * 60 * 60 * 1000];

/**
 * Whether a limit window has not begun yet, so that it has no reset to show.
 *
 * A window starts with the first request that counts against it. Until then Claude
 * sends no reset at all, while ChatGPT and Google send "now plus one whole window":
 * a time that moves along with the clock on every query and is never reached. Google
 * uses 1970-01-01 for the same thing in some answers. Shown as a reset, all of them
 * promise something that does not happen — the datapoint stays empty instead.
 *
 * @param percent the utilisation of the window
 * @param resetMs the reported reset (ms since epoch)
 * @param nowMs current time (ms)
 * @param lengthMs the length of the window, where the answer names it (ms)
 * @returns true while the window is not running
 */
export function windowNotRunning(percent: number, resetMs: number, nowMs: number, lengthMs?: number): boolean {
  if (resetMs <= 0) {
    return true;
  }
  if (percent > 0) {
    return false;
  }
  const lengths = lengthMs ? [lengthMs] : COMMON_LENGTHS_MS;
  return lengths.some(length => Math.abs(resetMs - nowMs - length) <= TOLERANCE_MS);
}
