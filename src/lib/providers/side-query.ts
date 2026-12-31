import { errorText } from "../error-text";
import { LogOnce, type LogOnceLogger } from "../log-once";
import { FetchError } from "../provider";

/** Reports nothing — for callers without a log. */
export const SILENT_LOG: LogOnceLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/**
 * The second query of an account: its failure must not discard the usage answer that
 * already arrived, so the round goes on and the last values stay.
 *
 * That used to happen in silence — the account stayed green while the shared limits of
 * a Google account could stand still for weeks. Now the fleet's `LogOnce` says it once
 * and says once that it is over. Kept from it are two cases: an account that never got
 * these values has lost nothing, and a lost connection is a state the main query shows.
 */
export class SideQuery {
  private delivered = false;
  private readonly once: LogOnce;

  /**
   * @param what what the query brings, as the log names it
   * @param log where to report to
   */
  public constructor(
    private readonly what: string,
    private readonly log: LogOnceLogger,
  ) {
    this.once = new LogOnce(log);
  }

  /** The query brought values. */
  public succeeded(): void {
    this.delivered = true;
    this.once.recovered(this.what, `${this.what} are being delivered`);
  }

  /**
   * The query failed.
   *
   * @param error the thrown value
   */
  public failed(error: unknown): void {
    const text = `${this.what} could not be read — ${errorText(error)}; the last values are kept`;
    if (!this.delivered || (error instanceof FetchError && error.kind === "network")) {
      this.log.debug(text);
      return;
    }
    // One kind for every text: whether the service answers 500 or 503, the values
    // are missing for the same reason until they arrive again.
    this.once.report(this.what, text, { kind: "failed" });
  }
}
