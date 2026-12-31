import { errorText } from "../error-text";
import { FetchError } from "../provider";

/** Where a {@link SideQuery} reports to. */
export interface SideQueryLog {
  /** Everything that needs no action. */
  debug(message: string): void;
  /** The recovery from a warning. */
  info(message: string): void;
  /** The first refusal after the values had been arriving. */
  warn(message: string): void;
}

/** Reports nothing — for callers without a log. */
export const SILENT_LOG: SideQueryLog = { debug: () => undefined, info: () => undefined, warn: () => undefined };

/**
 * The second query of an account: its failure must not discard the usage answer that
 * already arrived, so the round goes on and the last values stay.
 *
 * That used to happen in silence — the account stayed green while the shared limits of
 * a Google account could stand still for weeks. Now the first refusal is one warning
 * and the recovery one line. Only where values had arrived before: an account the
 * provider never offers them to has lost nothing. A lost connection stays in `debug`,
 * it is a state and the main query shows it.
 */
export class SideQuery {
  private delivered = false;
  private warned = false;

  /**
   * @param what what the query brings, as the log names it
   * @param log where to report to
   */
  public constructor(
    private readonly what: string,
    private readonly log: SideQueryLog,
  ) {}

  /** The query brought values. */
  public succeeded(): void {
    this.delivered = true;
    if (this.warned) {
      this.warned = false;
      this.log.info(`${this.what} are being delivered again`);
    }
  }

  /**
   * The query failed.
   *
   * @param error the thrown value
   */
  public failed(error: unknown): void {
    const text = `${this.what} could not be read — ${errorText(error)}; the last values are kept`;
    const connection = error instanceof FetchError && error.kind === "network";
    if (!this.delivered || this.warned || connection) {
      this.log.debug(text);
      return;
    }
    this.warned = true;
    this.log.warn(text);
  }
}
