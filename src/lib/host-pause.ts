/** First pause after a throttle that names no wait (ms); doubles per repeat. */
export const PAUSE_START_MS = 10 * 60 * 1000;
/** Ceiling of the doubled pause (ms). */
export const PAUSE_MAX_MS = 60 * 60 * 1000;
/**
 * How much earlier than asked our OWN pause ends (ms).
 *
 * The poll engine counts its backoff from the start of the round, and a request goes
 * out a moment later than its round. Without the margin the tick that lands exactly
 * on the end of the backoff would find the host still held and lose a whole interval.
 * A wait the provider named is never shortened.
 */
const PAUSE_MARGIN_MS = 30_000;

/** What one throttled host is held by. */
interface Hold {
  /** When the refusal arrived — a request sent before that says nothing about the hold. */
  since: number;
  /** Until when nobody asks this host (ms since epoch). */
  until: number;
  /** The pause without the provider's own wait, the base of the next doubling (ms). */
  stepMs: number;
}

/**
 * Who has to wait after a 429: the HOST, not the account that happened to get it.
 *
 * No provider this adapter asks documents a throttle per account for these calls, and
 * two of them say the opposite: OpenRouter counts requests per client IP address, and
 * OpenAI's cost report can share one limit across organizations on the same network. A
 * second account on the same host, a sign-in or a token refresh therefore walks into
 * the very same lock — so all of them ask here first.
 */
export class HostPause {
  private readonly holds = new Map<string, Hold>();

  /**
   * How long the host of a request still has to be left alone.
   *
   * @param url the request URL
   * @param nowMs current time (ms)
   * @returns the remaining wait in ms, 0 when the host may be asked
   */
  public remaining(url: string, nowMs: number): number {
    return Math.max(0, (this.holds.get(new URL(url).host)?.until ?? 0) - nowMs);
  }

  /**
   * The host answered a request with a throttle.
   *
   * @param url the request URL
   * @param startedAt when that request was sent (ms)
   * @param nowMs when the answer arrived (ms)
   * @param askedMs the wait the provider named (`Retry-After`), where it named one
   */
  public refused(url: string, startedAt: number, nowMs: number, askedMs = 0): void {
    const { host } = new URL(url);
    const known = this.holds.get(host);
    // Two requests in flight at once are ONE throttle: the second refusal must not
    // double a pause that had not even begun when it was sent.
    const sameThrottle = known !== undefined && startedAt < known.since;
    const stepMs = !known ? PAUSE_START_MS : sameThrottle ? known.stepMs : Math.min(PAUSE_MAX_MS, known.stepMs * 2);
    this.holds.set(host, {
      since: sameThrottle ? known.since : nowMs,
      // The provider's word beats our guess in both directions: a named wait of two
      // minutes must not keep a sign-in out for ten.
      until: Math.max(known?.until ?? 0, askedMs > 0 ? nowMs + askedMs : startedAt + stepMs - PAUSE_MARGIN_MS),
      stepMs,
    });
  }

  /**
   * The host answered a request without a throttle — the next one starts over.
   *
   * @param url the request URL
   * @param startedAt when that request was sent (ms)
   */
  public answered(url: string, startedAt: number): void {
    const { host } = new URL(url);
    const known = this.holds.get(host);
    if (known && startedAt >= known.since) {
      this.holds.delete(host);
    }
  }

  /** Forget every hold. */
  public clear(): void {
    this.holds.clear();
  }
}
