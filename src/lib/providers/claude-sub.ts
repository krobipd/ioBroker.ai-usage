import { getJson, type JsonFetch, type JsonPost } from "../http";
import type { I18nKey } from "../i18n";
import { withAuthRetry } from "./auth-retry";
import {
  FetchError,
  type LimitWindow,
  type TokenSet,
  type TokenStore,
  type UsageProvider,
  type UsageSnapshot,
} from "../provider";
import { emptyWindowNames, finiteNumber, sanitizeId } from "../pure-helpers";
import { CLAUDE_OAUTH, refreshTokens } from "./claude-auth";

/**
 * The top-level keys a usage answer is recognised by. Presence is what counts —
 * their VALUES are null on an account that has not used anything yet.
 */
const CLAUDE_USAGE_KEYS = ["limits", "five_hour", "seven_day", "seven_day_sonnet", "extra_usage", "spend"] as const;

/**
 * Parse a Claude subscription `GET /api/oauth/usage` response into a snapshot.
 *
 * Source-verified against the HA reference integration (trickv/hass-claude-usage):
 * the LIVE per-scope meters are the top-level `limits[]` array (kind session /
 * weekly_all / weekly_scoped + scope.model/surface, percent, resets_at); the flat
 * `five_hour`/`seven_day*` keys are placeholders on current accounts and serve only
 * as a fallback. Extra usage arrives as `extra_usage` (credits × decimal_places) or
 * the newer `spend` schema (money objects with amount_minor/exponent).
 *
 * @param body the usage response
 * @returns the snapshot
 */
export function parseClaudeUsage(body: unknown): UsageSnapshot {
  if (typeof body !== "object" || body === null) {
    // "service", not "network": a body we could parse but cannot understand
    // means the service ANSWERED and is broken — reporting it as "no
    // connection" (with three tolerated attempts) hid a real fault.
    throw new FetchError("service", "unexpected usage response");
  }
  const raw = body as Record<string, unknown>;
  // Drift guard on the KEYS, not on the parsed result. An account that has used
  // nothing yet sends the same keys with null values — that is a legitimately
  // empty snapshot. A body that carries none of these keys at all is a shape that
  // moved under us, and "the account reports nothing" would then switch every
  // alarm off in silence and take the whole limit tree with it (decision 21: an
  // answer that arrived but cannot be understood is a service fault).
  if (!CLAUDE_USAGE_KEYS.some(key => key in raw)) {
    throw new FetchError("service", "the usage response carries none of the known fields");
  }
  const limits: LimitWindow[] = [];
  const seen = new Set<string>();
  const withoutValue: string[] = [];
  let lockWithoutValue: string | undefined;
  const push = (
    name: string,
    label: string,
    percent: unknown,
    resetsAt: unknown,
    scoped = false,
    labelKey: I18nKey = "nameWindowOther",
    labelArg?: string,
    active?: unknown,
    lockedReason?: unknown,
  ): void => {
    const id = sanitizeId(name);
    // `finiteNumber`, not `Number`: the API sends null for a bucket that does not
    // apply, and `Number(null)` is 0 — a window nobody has an allowance for would
    // have been reported as "0 % used".
    const value = finiteNumber(percent);
    if (!id || seen.has(id)) {
      return;
    }
    if (value === undefined) {
      withoutValue.push(id);
      if (!scoped && typeof lockedReason === "string" && lockedReason) {
        lockWithoutValue = lockedReason;
      }
      return;
    }
    seen.add(id);
    const window: LimitWindow = { name: id, label, percent: value, labelKey };
    if (labelArg !== undefined) {
      window.labelArg = labelArg;
    }
    if (typeof resetsAt === "string" && resetsAt) {
      window.resetAt = resetsAt;
    }
    if (scoped) {
      window.scoped = true;
    }
    if (typeof active === "boolean") {
      window.active = active;
    }
    if (typeof lockedReason === "string" && lockedReason) {
      window.lockedReason = lockedReason;
    }
    limits.push(window);
  };

  // The plan-wide blocks carry things the limits[] entries do not always carry:
  // the reason the provider CLOSED a window (measured 2026-09-06, `locked_reason`
  // sits on five_hour/seven_day only), and — in both recordings we hold of that
  // same answer — the session window's `resets_at`. Read from here and hand to the
  // matching bucket.
  const flatField = (key: string | undefined, field: string): unknown => {
    const block = key === undefined ? undefined : raw[key];
    return typeof block === "object" && block !== null ? (block as Record<string, unknown>)[field] : undefined;
  };

  // The live meters: limits[] — buckets keyed by kind + model + surface.
  if (Array.isArray(raw.limits)) {
    for (const entry of raw.limits) {
      if (typeof entry !== "object" || entry === null) {
        continue;
      }
      const limit = entry as Record<string, unknown>;
      const kind = typeof limit.kind === "string" ? limit.kind : "";
      if (!kind) {
        continue;
      }
      const scope = (limit.scope ?? {}) as Record<string, unknown>;
      const model = ((scope.model ?? {}) as Record<string, unknown>).display_name;
      const surface = scope.surface;
      const nameParts = [kind === "session" ? "session" : kind === "weekly_all" ? "week" : kind];
      const labelParts = [
        kind === "session" ? "Session (5 h)" : kind === "weekly_all" ? "Week (all models)" : kind.replace(/_/g, " "),
      ];
      if (typeof model === "string" && model) {
        nameParts.push(model);
        labelParts.push(model);
      }
      if (typeof surface === "string" && surface) {
        nameParts.push(surface);
        labelParts.push(`(${surface})`);
      }
      // `session` and `weekly_all` are the plan-wide meters; every other kind
      // (weekly_scoped and friends) covers ONE model and must not drive the
      // account's warning — see LimitWindow.scoped.
      const scoped = kind !== "session" && kind !== "weekly_all";
      // The name in the tree is translated; the English `label` above stays for the
      // log lines. A model or surface the provider named is the only foreign part
      // and rides along as the `%s`.
      const foreign = [typeof model === "string" ? model : "", typeof surface === "string" ? surface : ""]
        .filter(Boolean)
        .join(" ");
      const labelKey =
        kind === "session" ? "nameWindowSession" : kind === "weekly_all" ? "nameWindowWeek" : "nameWindowModelWeek";
      // Which flat block speaks for this bucket. Computed ONCE: `locked_reason` and
      // `resets_at` both come from it, and spelling the mapping out twice is how
      // the second one was missed.
      const flatKey = kind === "session" ? "five_hour" : kind === "weekly_all" ? "seven_day" : undefined;
      push(
        nameParts.join("-"),
        labelParts.join(" "),
        limit.percent,
        // Both recordings we hold of the 2026-09-06 answer carry no `resets_at` on
        // the session entry while the flat block has it — the window's end was
        // known and the datapoint stayed empty. The entry wins where it has one.
        limit.resets_at ?? flatField(flatKey, "resets_at"),
        scoped,
        labelKey,
        labelKey === "nameWindowModelWeek" ? foreign || kind.replace(/_/g, " ") : undefined,
        // The provider names the window that is in force right now — no guessing
        // needed for the account that has the flag.
        limit.is_active,
        flatField(flatKey, "locked_reason"),
      );
    }
  }

  // The flat blocks: the whole answer for older payloads without the limits[] array.
  // Next to it they speak for the two plan-wide windows it left out — a session nobody
  // has started has no entry there, only `five_hour: null` (recorded 2026-11-08).
  const flat = (
    key: string,
    name: string,
    label: string,
    labelKey: I18nKey,
    scoped = false,
    labelArg?: string,
  ): void => {
    if (key in raw) {
      const data = (raw[key] ?? {}) as Record<string, unknown>;
      push(name, label, data.utilization, data.resets_at, scoped, labelKey, labelArg, undefined, data.locked_reason);
    }
  };
  const older = limits.length === 0;
  flat("five_hour", "session", "Session (5 h)", "nameWindowSession");
  flat("seven_day", "week", "Week (all models)", "nameWindowWeek");
  if (older) {
    flat("seven_day_sonnet", "week-sonnet", "Week Sonnet", "nameWindowModelWeek", true, "Sonnet");
  }

  const snapshot: UsageSnapshot = {};
  if (limits.length > 0) {
    snapshot.limits = limits;
  }
  // A closed window without a value is no window in the tree, but still a closed one.
  if (lockWithoutValue && !limits.some(window => !window.scoped && window.lockedReason)) {
    snapshot.lockedReason = lockWithoutValue;
  }
  const emptyWindows = emptyWindowNames(withoutValue, limits);
  if (emptyWindows) {
    snapshot.emptyWindows = emptyWindows;
  }
  applyExtraUsage(raw, snapshot);
  return snapshot;
}

/**
 * The currency an extra-usage block is billed in.
 *
 * The answer names it (`extra_usage.currency`, and in the `spend` schema every money
 * object carries its own) — an EU account is billed in EUR (CodexBar issue #97:
 * "5,50 € spent with a 10 € monthly limit"). Written as USD, those euros were added
 * to real dollars in `total.costs`, against decision 8 (decision 96).
 *
 * @param raw the currency the provider named
 * @returns the upper-case code, USD where the answer names none
 */
function currencyOf(raw: unknown): string {
  return typeof raw === "string" && raw.trim() ? raw.trim().toUpperCase() : "USD";
}

/**
 * Map the extra-usage block (either schema) onto credits + monthly costs.
 *
 * @param raw the usage response
 * @param snapshot the snapshot to extend
 */
function applyExtraUsage(raw: Record<string, unknown>, snapshot: UsageSnapshot): void {
  const extra = raw.extra_usage as Record<string, unknown> | undefined | null;
  const spend = raw.spend as Record<string, unknown> | undefined | null;
  // `finiteNumber`, not `Number`: `Number(null)` is 0, and this block is the one
  // place in the adapter that still used the raw conversion. A null amount would
  // have been written as a $0 ceiling and a $0 month — as fact, and into
  // `total.costs.month` with it.
  if (extra && extra.is_enabled === true) {
    const divisor = 10 ** (finiteNumber(extra.decimal_places) ?? 2);
    const used = finiteNumber(extra.used_credits);
    const limit = finiteNumber(extra.monthly_limit);
    const currency = currencyOf(extra.currency);
    snapshot.credits = {
      used: used !== undefined ? used / divisor : undefined,
      limit: limit !== undefined ? limit / divisor : undefined,
      percent: finiteNumber(extra.utilization),
      currency,
    };
    if (snapshot.credits.used !== undefined) {
      snapshot.costs = { month: snapshot.credits.used, currency };
    }
    return;
  }
  if (spend && spend.enabled === true) {
    const money = (value: unknown): number | undefined => {
      const obj = value as Record<string, unknown> | null | undefined;
      const amount = finiteNumber(obj?.amount_minor);
      return amount !== undefined ? amount / 10 ** (finiteNumber(obj?.exponent) ?? 2) : undefined;
    };
    const used = money(spend.used);
    const currency = currencyOf(
      (spend.used as Record<string, unknown> | null | undefined)?.currency ??
        (spend.limit as Record<string, unknown> | null | undefined)?.currency,
    );
    snapshot.credits = {
      used,
      limit: money(spend.limit),
      percent: finiteNumber(spend.percent),
      currency,
    };
    if (used !== undefined) {
      snapshot.costs = { month: used, currency };
    }
  }
}

/**
 * The Claude subscription provider: keeps the access token fresh (refresh 60 s
 * before expiry, persisted via the store) and reads the usage meters.
 *
 * The tokens are read from the store on every round and never kept here. Holding
 * them would survive a sign-out — the file would be gone, the adapter would keep
 * polling with what it still had, and the next refresh would write the file back.
 * The store owns the tokens and their cache; this module only uses them.
 *
 * @param store the token storage
 * @param postJson the JSON-POST seam (token refresh)
 * @param fetchJson the JSON-GET seam
 * @param now clock (ms) — injected for tests
 * @returns the provider
 */
export function claudeSubProvider(
  store: TokenStore,
  postJson: JsonPost,
  fetchJson: JsonFetch = getJson,
  now: () => number = Date.now,
): UsageProvider {
  return {
    kind: "claude-sub",
    fetch: async (): Promise<UsageSnapshot> => {
      let tokens: TokenSet | null = await store.load();
      if (!tokens) {
        // NOT `auth`: nobody has signed in yet. `auth` means the provider REJECTED
        // a sign-in, and treating the two alike greeted a new user with a warning,
        // a notification and a red error before they reached the sign-in button.
        throw new FetchError("no-credentials", "Not signed in — start the Claude sign-in in the instance settings");
      }
      if (now() >= tokens.expiresAt - 60_000) {
        const previous = tokens;
        tokens = await refreshTokens(tokens, postJson, now());
        await store.replace(previous, tokens);
      }
      const body = await withAuthRetry(
        tokens,
        store,
        current => refreshTokens(current, postJson, now()),
        current =>
          fetchJson(CLAUDE_OAUTH.usageUrl, {
            Authorization: `Bearer ${current.accessToken}`,
            "anthropic-beta": CLAUDE_OAUTH.betaHeader,
            // The claude-code identity, NOT our own name: the endpoint's throttle
            // bucket keys on this header, and our previous "ioBroker.ai-usage"
            // identity sat in the aggressive bucket — see CLAUDE_OAUTH.userAgent.
            "User-Agent": CLAUDE_OAUTH.userAgent,
          }),
      );
      return parseClaudeUsage(body);
    },
  };
}
