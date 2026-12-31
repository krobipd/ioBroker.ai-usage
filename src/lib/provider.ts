import type { I18nKey } from "./i18n";

/**
 * How a subscription account is signed in. Each provider dictates its own flow —
 * the admin panel renders the matching instructions, the adapter drives the rest.
 *
 * - `paste-code`: the user opens a link, signs in and pastes the code shown there (Claude).
 * - `device-code`: the adapter shows a short code the user types on the provider's page,
 *   then polls until the user confirmed (ChatGPT/Codex).
 * - `paste-url`: the user opens a link, signs in and lands on a browser error page whose
 *   ADDRESS carries the code — the whole address is pasted back (Gemini, the only redirect
 *   Google accepts for the usable client; measured 2026-08-26).
 */
export type SignInFlow = "paste-code" | "device-code" | "paste-url";

/** One entry of the provider catalogue. */
export interface ProviderEntry {
  /** The provider kind — the value stored in the account row. */
  readonly kind: string;
  /** Readable name for log lines and the admin row; never the internal kind. */
  readonly label: string;
  /** How this subscription signs in; absent for key-based accounts. */
  readonly flow?: SignInFlow;
  /** Fixed object id of the subscription's account; key accounts derive theirs from the credential. */
  readonly accountId?: string;
  /** True where the usage report needs an ORGANISATION admin key, not an ordinary API key. */
  readonly needsAdminKey?: boolean;
}

/**
 * Every provider the adapter speaks, in one table.
 *
 * There used to be five: the kind union here, the kind list in `pure-helpers`, the
 * fixed account ids, and the flow and label maps in `sign-in.ts` — five places to
 * keep in step for one new provider, with nothing to catch a miss. Everything below
 * is derived from this table now.
 */
const PROVIDER_TABLE = [
  { kind: "claude-sub", label: "Claude", flow: "paste-code", accountId: "claude" },
  { kind: "chatgpt-sub", label: "ChatGPT", flow: "device-code", accountId: "chatgpt" },
  { kind: "gemini-sub", label: "Gemini", flow: "paste-url", accountId: "gemini" },
  { kind: "openrouter", label: "OpenRouter" },
  { kind: "deepseek", label: "DeepSeek" },
  { kind: "openai", label: "OpenAI", needsAdminKey: true },
  { kind: "anthropic-api", label: "Anthropic", needsAdminKey: true },
] as const;

/** The provider kinds the adapter speaks — derived, so it can never drift from the table. */
export type ProviderKind = (typeof PROVIDER_TABLE)[number]["kind"];

/**
 * The catalogue as a plain list: same entries, widened so the optional fields can
 * be read on every one of them.
 */
export const PROVIDERS: readonly ProviderEntry[] = PROVIDER_TABLE;

/** One limit window (session, week, per-model) — the same shape for every provider. */
export interface LimitWindow {
  /** Window name; becomes the object id segment (session, week, a model name, month). */
  name: string;
  /**
   * English label — for LOG lines and warning messages, which are English fleet-wide.
   * The object name does NOT come from here; see {@link LimitWindow.labelKey}.
   */
  label: string;
  /**
   * i18n key for the window's object name, resolved to the full translation object.
   *
   * The channel of a limit window is an object like any other and must carry all
   * eleven languages (live-tree gate 2026-09-05: "Session (5 h)" and
   * "Week (all models)" sat in the tree as plain English — they are OUR wording, not
   * a name that came from the provider).
   */
  labelKey: I18nKey;
  /**
   * The foreign part of the name, where there is one — a model or surface the
   * provider named. It is substituted into the key's `%s` in every language.
   */
  labelArg?: string;
  /** Utilisation in percent (0-100+). */
  percent: number;
  /** When the window resets (ISO timestamp), if the source reports it. */
  resetAt?: string;
  /**
   * True when this window covers only a PART of the plan — a single model or
   * surface that sits next to a plan-wide window of the same period.
   *
   * Such a bucket is reported as its own datapoint but never drives the account's
   * warning: a model the user does not use can sit at 100 % forever, and a counter
   * that never falls is worse than no counter (krobi 2026-08-26: "that only concerns
   * Fable, not in general"). Providers whose ONLY buckets are per-model (Google)
   * leave this unset — there the model buckets are the plan.
   */
  scoped?: boolean;
  /**
   * True while this window is the one currently in force for the account — the
   * limit the user runs into next.
   *
   * Claude states it per window (`limits[].is_active`, measured 2026-09-06: with
   * Fable at 97 % the model window is active while session at 8 % and week at
   * 54 % are not); where a provider does not, the tree builder marks the window
   * that speaks for the account instead, so the datapoint means the same thing
   * everywhere. It is an indicator only — the account's warning stays on the
   * plan-wide windows (krobi 2026-09-06: "Fable at 100 % is the Fable
   * limit, but neither the 5 h limit nor the weekly limit").
   */
  active?: boolean;
  /**
   * The provider's own reason for having CLOSED this window, where it says so
   * (Claude's `locked_reason` on the session and week windows).
   *
   * This is the honest answer to "am I locked out", which the adapter otherwise
   * has to guess from `percent >= 100`. It carries no datapoint of its own — it
   * feeds `limitReached` and one log line.
   */
  lockedReason?: string;
}

/** Granted budget (prepaid money or request credits). */
export interface CreditInfo {
  /** Used amount. */
  used?: number;
  /** Granted ceiling; undefined = unlimited/unknown. */
  limit?: number;
  /** Remaining amount. */
  remaining?: number;
  /** Utilisation in percent, when both used and limit are known. */
  percent?: number;
  /** Granted (gifted) part of the balance, where the source distinguishes it (DeepSeek). */
  granted?: number;
  /** Topped-up (paid) part of the balance. */
  toppedUp?: number;
  /** Currency code ("USD", "CNY") — or a unit word for piece-counters. */
  currency: string;
  /** True when the credits are pieces (requests), not money — excluded from cost totals. */
  pieces?: boolean;
  /**
   * Purchasable limit-reset vouchers currently available (ChatGPT/Codex "rate limit
   * reset credits"). A count of pieces, never money.
   */
  resetCredits?: number;
  /**
   * When the next available reset voucher expires (ISO timestamp); empty string
   * while none is held — the datapoint stays, and the tree writes it without a
   * value (decision 72).
   */
  resetCreditsNextExpiry?: string;
}

/** Real money spent. */
export interface CostInfo {
  /** Spent today. */
  today?: number;
  /** Spent this month (or billing period). */
  month?: number;
  /** Lifetime counter, where the source only reports that. */
  total?: number;
  /** Projected month-end spend (computed by the provider module, marked in the object name). */
  projectedMonth?: number;
  /** Currency code. */
  currency: string;
}

/** Token counters (API accounts). */
export interface TokenInfo {
  /** Input tokens today. */
  inputToday?: number;
  /** Output tokens today. */
  outputToday?: number;
  /**
   * Per-model breakdown. Tokens only — the cost field that used to sit here had
   * no producer: the OpenAI cost report groups by line item, not by model, so
   * nothing ever filled it and the tree never created the datapoint.
   */
  perModel?: { model: string; tokens?: number }[];
}

/**
 * A transport-neutral usage snapshot — one fetch result. Only what the source
 * actually delivered is present. The tree builder creates nothing for absent
 * PARTS (a missing credits/costs/tokens block), but inside a delivered part the
 * time-stamp companions always exist, and existing datapoints outlive a
 * momentary omission — see snapshot-tree.ts.
 */
export interface UsageSnapshot {
  /** Limit windows (subscription accounts). */
  limits?: LimitWindow[];
  /**
   * Names of windows the answer NAMES without a value — a null block or a null
   * percentage, as Claude sends for a session nobody has started. Not a window that is
   * gone: its datapoints stay and are emptied. Not a window at 0 % either, and never a
   * reason to create one — providers also send null for windows the account never had.
   */
  emptyWindows?: string[];
  /**
   * Why the provider stopped the whole account, where no plan-wide window with a value
   * carries that (`LimitWindow.lockedReason`) — a workspace seat without an allowance
   * of its own has none. Feeds `limitReached` exactly like a closed window.
   */
  lockedReason?: string;
  /** Granted budget. */
  credits?: CreditInfo;
  /** Real money spent. */
  costs?: CostInfo;
  /** Token counters. */
  tokens?: TokenInfo;
  /** Provider-specific extra flags (e.g. DeepSeek `available`). */
  available?: boolean;
}

/**
 * Why a fetch failed — drives reachability, backoff and notifications.
 *
 * `auth` and `rate-limit` mean the AI service ANSWERED (it is online, it just said
 * no), `service` means it answered with a server fault of its own, and `network`
 * means we never reached it. Keeping the last two apart is what lets the adapter
 * say whether the AI service is down or the ioBroker host has no connection.
 *
 * `no-credentials` is not a failure of the provider at all: nobody has signed in
 * yet, or no API key is selected. It has to stay apart from `auth`, which means a
 * sign-in the provider REJECTED — running the two together greeted a new user with
 * a warning, a notification and a red "the stored sign-in was rejected" before they
 * ever got to the sign-in button, and did the same after every deliberate sign-out.
 */
export type FetchErrorKind = "auth" | "rate-limit" | "service" | "network" | "no-credentials";

/** What an HTTP failure carries besides its class — the facts a caller may need to decide on. */
export interface FetchErrorDetails {
  /** The HTTP status the provider answered with; absent when nothing was answered. */
  status?: number;
  /** How long the provider asked us to wait (`Retry-After`), in ms. */
  retryAfterMs?: number;
  /** True when no request was sent, because the host is still being left alone after a throttle. */
  held?: boolean;
}

/** A typed fetch failure. */
export class FetchError extends Error {
  /** The HTTP status, where the failure came from an answer (see {@link FetchErrorDetails.status}). */
  public readonly status?: number;
  /** The provider's own wait request, where it sent one (see {@link FetchErrorDetails.retryAfterMs}). */
  public readonly retryAfterMs?: number;
  /** Whether the request was never sent (see {@link FetchErrorDetails.held}). */
  public readonly held: boolean;

  /**
   * @param kind the failure class
   * @param message the human-readable reason
   * @param details the HTTP status and the provider's wait request, where known
   */
  public constructor(
    public readonly kind: FetchErrorKind,
    message: string,
    details: FetchErrorDetails = {},
  ) {
    super(message);
    this.name = "FetchError";
    this.status = details.status;
    this.retryAfterMs = details.retryAfterMs;
    this.held = details.held === true;
  }
}

/** One account's usage source. Implementations are pure fetch+parse — no ioBroker inside. */
export interface UsageProvider {
  /** Which provider this is. */
  readonly kind: ProviderKind;
  /** Fetch the current snapshot; throws {@link FetchError} on failure. */
  fetch(): Promise<UsageSnapshot>;
}

/** Persisted OAuth tokens of one subscription account. */
export interface TokenSet {
  /** The bearer token used for the usage call. */
  accessToken: string;
  /** The token used to obtain a fresh access token. */
  refreshToken: string;
  /** Absolute expiry of {@link accessToken} in ms since epoch. */
  expiresAt: number;
  /** Provider-specific extra the usage call needs (e.g. ChatGPT account id). */
  accountRef?: string;
}

/** Where a subscription's tokens live. Keyed by PROVIDER, never by account name. */
export interface TokenStore {
  /** Read the stored tokens, or null when never signed in. */
  load(): Promise<TokenSet | null>;
  /** Persist tokens (encrypted by the adapter). */
  save(tokens: TokenSet): Promise<void>;
  /**
   * Take over tokens the PROVIDER has already rotated, replacing `previous`.
   *
   * Separate from {@link save} because the two have opposite failure rules. A
   * sign-in is the user standing in front of the adapter: if it cannot be written,
   * they have to be told. A refresh has already happened on the server — the old
   * refresh token is spent the moment the answer arrives (they rotate and are
   * single-use) — so the fresh pair must be kept even when the disk refuses, and
   * it must NOT be written at all if a sign-out has meanwhile emptied the store.
   */
  replace(previous: TokenSet, next: TokenSet): Promise<void>;
  /** Forget the tokens (sign out / unusable refresh token). */
  clear(): Promise<void>;
}
