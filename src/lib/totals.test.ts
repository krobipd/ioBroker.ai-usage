import { computeTotals } from "./totals";

/** A fixed "now" — money only counts in the UTC day/month it was fetched for. */
const NOW = Date.UTC(2026, 8, 25, 12);

describe("computeTotals", () => {
  test("sums USD costs, tracks max percent, counts warnings and reachability", () => {
    const totals = computeTotals(
      [
        {
          reachable: true,
          warning: true,
          snapshot: {
            limits: [{ name: "week", label: "Week", labelKey: "nameWindowSession", percent: 82 }],
            costs: { month: 3.2, currency: "USD" },
          },
        },
        {
          reachable: true,
          warning: false,
          snapshot: { costs: { today: 0.8, month: 14.6, projectedMonth: 22, currency: "USD" } },
        },
        { reachable: false, warning: false },
      ],
      3,
      NOW,
    );
    expect(totals.costsToday).toBe(0.8);
    expect(totals.costsMonth).toBe(17.8);
    // Without its own projection, an account contributes its month spend.
    expect(totals.costsProjectedMonth).toBe(25.2);
    expect(totals.maxLimitPercent).toBe(82);
    expect(totals.warningsActive).toBe(1);
    expect(totals.limitReached).toBe(false);
    expect(totals.accountsReachable).toBe(2);
    expect(totals.accounts).toBe(3);
  });

  test("a full window flips limitReached", () => {
    const totals = computeTotals(
      [
        {
          reachable: true,
          warning: true,
          snapshot: { limits: [{ name: "s", label: "S", labelKey: "nameWindowSession", percent: 100 }] },
        },
      ],
      1,
      NOW,
    );
    expect(totals.limitReached).toBe(true);
  });

  test("a window the provider LOCKED lifts the sum as well", () => {
    // Decision 36 on both levels. Reading the percentage alone the sum said "no
    // limit reached" while the account's own limitReached said true at 42 % — two
    // datapoints of one adapter contradicting each other about the same fact.
    const snapshot = {
      limits: [
        {
          name: "session",
          label: "Session (5 h)",
          labelKey: "nameWindowSession" as const,
          percent: 42,
          lockedReason: "usage_limit_reached",
        },
      ],
    };
    expect(computeTotals([{ snapshot, reachable: true, warning: false }], 1, NOW).limitReached).toBe(true);
  });

  test("a locked MODEL window does not lift the sum — it never spoke for the account", () => {
    const snapshot = {
      limits: [
        {
          name: "fable",
          label: "Week (Fable)",
          labelKey: "nameWindowModelWeek" as const,
          percent: 42,
          scoped: true,
          lockedReason: "usage_limit_reached",
        },
      ],
    };
    expect(computeTotals([{ snapshot, reachable: true, warning: false }], 1, NOW).limitReached).toBe(false);
  });

  test("foreign currencies and piece-credits stay out of the money sums", () => {
    const totals = computeTotals(
      [
        { reachable: true, warning: false, snapshot: { costs: { month: 99, currency: "CNY" } } },
        {
          reachable: true,
          warning: false,
          snapshot: { credits: { used: 165, limit: 300, percent: 55, currency: "requests", pieces: true } },
        },
      ],
      2,
      NOW,
    );
    expect(totals.costsMonth).toBe(0);
    // The piece-credit percent still counts as a limit utilisation.
    expect(totals.maxLimitPercent).toBe(55);
  });

  test("accounts counts what the user configured, not what could be polled", () => {
    // Two accounts switched on, one of them without a usable credential: the user
    // reads their own list, so a smaller number would just look broken.
    const totals = computeTotals([{ reachable: true, warning: false }], 2, NOW);
    expect(totals.accounts).toBe(2);
    expect(totals.accountsReachable).toBe(1);
  });

  test("an empty account list yields zeroed totals", () => {
    const totals = computeTotals([], 0, NOW);
    expect(totals).toMatchObject({
      costsToday: 0,
      costsMonth: 0,
      maxLimitPercent: 0,
      warningsActive: 0,
      limitReached: false,
      accountsReachable: 0,
      accounts: 0,
    });
  });
});
